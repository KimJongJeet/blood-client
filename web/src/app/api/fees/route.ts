import { BLOOD_RPC_CORS_HEADERS, isValidAddress } from "@/lib/blood-rpc";
import { resolvePriorityFeeOracle } from "@/lib/blood-rpc-server";
import { isTooMuch } from "@/lib/pace";

export const dynamic = "force-dynamic";
export const preferredRegion = ["fra1", "cdg1", "lhr1"];

const FEES_RATE_LIMIT = 120;

export async function OPTIONS() {
  return new Response(null, {
    status: 204,
    headers: {
      ...BLOOD_RPC_CORS_HEADERS,
      "Cache-Control": "public, max-age=86400",
    },
  });
}

/**
 * Zero-RPC Priority Fee Oracle REST API (`GET /api/fees?account=<optional>`).
 * Reads live per-slot percentiles and fee tiers directly from Blood SVM (`/market/rpc/fees`),
 * degrading gracefully to Solana RPC `getRecentPrioritizationFees` only if Blood SVM is restarting.
 */
export async function GET(request: Request) {
  const startedAt = performance.now();

  if (isTooMuch(request, "fees", FEES_RATE_LIMIT)) {
    return Response.json(
      { error: "Too many requests. Wait a minute." },
      {
        status: 429,
        headers: {
          ...BLOOD_RPC_CORS_HEADERS,
          "Cache-Control": "no-store",
          "X-Blood-Source": "blood-svm",
          "X-Blood-Rpc-Calls": "0",
          "X-Blood-Latency-Ms": String(Math.max(0, Math.round(performance.now() - startedAt))),
        },
      },
    );
  }

  const rawAccount = new URL(request.url).searchParams.get("account");
  const account = rawAccount !== null ? rawAccount.trim() : "";
  if (account !== "" && !isValidAddress(account)) {
    return Response.json(
      { error: "Invalid Solana account address." },
      {
        status: 400,
        headers: {
          ...BLOOD_RPC_CORS_HEADERS,
          "Cache-Control": "no-store",
          "X-Blood-Source": "blood-svm",
          "X-Blood-Rpc-Calls": "0",
          "X-Blood-Latency-Ms": String(Math.max(0, Math.round(performance.now() - startedAt))),
        },
      },
    );
  }

  const outcome = await resolvePriorityFeeOracle(account || null);
  const latencyMs = Math.max(0, Math.round(performance.now() - startedAt));

  if (!outcome.ok) {
    return Response.json(
      { error: "Priority fee oracle is temporarily unavailable." },
      {
        status: 503,
        headers: {
          ...BLOOD_RPC_CORS_HEADERS,
          "Cache-Control": "no-store",
          "X-Blood-Source": outcome.source,
          "X-Blood-Rpc-Calls": String(outcome.rpcCalls),
          "X-Blood-Latency-Ms": String(latencyMs),
        },
      },
    );
  }

  return Response.json(outcome.data, {
    status: 200,
    headers: {
      ...BLOOD_RPC_CORS_HEADERS,
      "Cache-Control":
        outcome.source === "blood-svm"
          ? "public, max-age=0, s-maxage=2, stale-while-revalidate=10"
          : "no-store",
      "X-Blood-Source": outcome.source,
      "X-Blood-Rpc-Calls": String(outcome.rpcCalls),
      "X-Blood-Latency-Ms": String(latencyMs),
    },
  });
}
