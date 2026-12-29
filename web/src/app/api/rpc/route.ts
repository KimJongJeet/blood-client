import {
  BLOOD_RPC_CORS_HEADERS,
  type BloodSource,
  buildRpcCapabilitySummary,
  envelopeContainsMethod,
  MAX_RPC_BODY_BYTES,
  makeRpcError,
  parseRpcEnvelope,
  RPC_ERR,
} from "@/lib/blood-rpc";
import { dispatchBloodRpcEnvelope } from "@/lib/blood-rpc-server";
import { isTooMuch } from "@/lib/pace";

export const dynamic = "force-dynamic";
export const preferredRegion = ["fra1", "cdg1", "lhr1"];

const GENERAL_RATE_LIMIT = 600;
const SEND_RATE_LIMIT = 60;

function jsonRpcResponse(
  body: unknown,
  status: number,
  source: BloodSource,
  rpcCalls: number,
  startedAt: number,
  cacheControl = "no-store",
): Response {
  const latencyMs = Math.max(0, Math.round(performance.now() - startedAt));
  return Response.json(body, {
    status,
    headers: {
      ...BLOOD_RPC_CORS_HEADERS,
      "Cache-Control": cacheControl,
      "X-Blood-Source": source,
      "X-Blood-Rpc-Calls": String(rpcCalls),
      "X-Blood-Latency-Ms": String(latencyMs),
    },
  });
}

/** CORS preflight handler for cross-origin Solana JSON-RPC 2.0 callers. */
export async function OPTIONS() {
  return new Response(null, {
    status: 204,
    headers: {
      ...BLOOD_RPC_CORS_HEADERS,
      "Cache-Control": "public, max-age=86400",
    },
  });
}

/** Capability summary for `GET /api/rpc`. */
export async function GET() {
  return jsonRpcResponse(
    buildRpcCapabilitySummary(),
    200,
    "blood-node",
    0,
    performance.now(),
    "public, max-age=0, s-maxage=60, stale-while-revalidate=300",
  );
}

/**
 * Drop-in Solana JSON-RPC 2.0 + DAS + Priority Fee + General QUIC & Jito Bundle Write Path endpoint.
 * Serves zero-RPC-first directly from Blood Node, Blood SVM, Blood State NVMe, and Jito Block Engine,
 * transparently reporting `X-Blood-Source`, `X-Blood-Rpc-Calls`, and `X-Blood-Latency-Ms`.
 */
export async function POST(request: Request) {
  const startedAt = performance.now();

  if (isTooMuch(request, "blood-rpc", GENERAL_RATE_LIMIT)) {
    return jsonRpcResponse(
      makeRpcError(null, RPC_ERR.RATE_LIMITED, "Rate limit exceeded. Slow down and retry."),
      429,
      "blood-node",
      0,
      startedAt,
    );
  }

  const contentLengthHeader = request.headers.get("content-length");
  if (contentLengthHeader !== null) {
    const contentLength = Number(contentLengthHeader);
    if (Number.isFinite(contentLength) && contentLength > MAX_RPC_BODY_BYTES) {
      return jsonRpcResponse(
        makeRpcError(null, RPC_ERR.INVALID_REQUEST, "Request body exceeds maximum allowed size"),
        413,
        "blood-node",
        0,
        startedAt,
      );
    }
  }

  let rawText: string;
  try {
    rawText = await request.text();
  } catch {
    return jsonRpcResponse(
      makeRpcError(null, RPC_ERR.PARSE_ERROR, "Unable to read request body"),
      400,
      "blood-node",
      0,
      startedAt,
    );
  }

  if (rawText.length > MAX_RPC_BODY_BYTES) {
    return jsonRpcResponse(
      makeRpcError(null, RPC_ERR.INVALID_REQUEST, "Request body exceeds maximum allowed size"),
      413,
      "blood-node",
      0,
      startedAt,
    );
  }

  let parsedBody: unknown;
  try {
    parsedBody = JSON.parse(rawText);
  } catch {
    return jsonRpcResponse(
      makeRpcError(null, RPC_ERR.PARSE_ERROR, "Parse error"),
      200,
      "blood-node",
      0,
      startedAt,
    );
  }

  const envelope = parseRpcEnvelope(parsedBody);
  if (!envelope.ok) {
    return jsonRpcResponse(envelope.response, 200, "blood-node", 0, startedAt);
  }

  const isTxWrite = envelopeContainsMethod(envelope, "sendTransaction");
  const isBundleWrite = envelopeContainsMethod(envelope, "sendBundle");
  if ((isTxWrite || isBundleWrite) && isTooMuch(request, "blood-rpc-send", SEND_RATE_LIMIT)) {
    return jsonRpcResponse(
      makeRpcError(
        null,
        RPC_ERR.RATE_LIMITED,
        isBundleWrite && !isTxWrite
          ? "Bundle submission rate limit exceeded."
          : "Transaction submission rate limit exceeded.",
      ),
      429,
      isBundleWrite && !isTxWrite ? "blood-jito" : "blood-quic",
      0,
      startedAt,
    );
  }

  const outcome = await dispatchBloodRpcEnvelope(envelope);
  return jsonRpcResponse(outcome.body, 200, outcome.source, outcome.rpcCalls, startedAt);
}
