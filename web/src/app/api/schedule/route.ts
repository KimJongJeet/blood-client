import { BLOOD_RPC_CORS_HEADERS } from "@/lib/blood-rpc";
import {
  normalizeSchedulePayload,
  readNodeDirect,
  readState,
} from "@/lib/node";
import { isTooMuch } from "@/lib/pace";

export const dynamic = "force-dynamic";
export const preferredRegion = ["fra1", "cdg1", "lhr1"];

const SCHEDULE_RATE_LIMIT = 120;
const UPSTREAM_TIMEOUT_MS = 2_500;
const BLOOD_SOURCE_HEADER = "blood-state+blood-node";

function parseJsonSafe(raw: string | null): unknown {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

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
 * Zero-RPC Prophet QUIC leader schedule telemetry endpoint (`GET /api/schedule`).
 * Reads live epoch schedule verification from `blood-state` (`/state/schedule`) and
 * active lookahead window + lookup counters from `blood-node` (`/schedule`) in parallel.
 * Degrades gracefully when either upstream is restarting and never calls external Solana RPC.
 */
export async function GET(request: Request) {
  const startedAt = performance.now();

  if (isTooMuch(request, "schedule", SCHEDULE_RATE_LIMIT)) {
    return Response.json(
      { ok: false, error: "Too many requests. Wait a minute." },
      {
        status: 429,
        headers: {
          ...BLOOD_RPC_CORS_HEADERS,
          "Cache-Control": "no-store",
          "X-Blood-Source": BLOOD_SOURCE_HEADER,
          "X-Blood-Rpc-Calls": "0",
          "X-Blood-Latency-Ms": String(Math.max(0, Math.round(performance.now() - startedAt))),
        },
      },
    );
  }

  const [stateSettled, nodeSettled] = await Promise.allSettled([
    readState("/state/schedule", 0, UPSTREAM_TIMEOUT_MS),
    readNodeDirect("/schedule", UPSTREAM_TIMEOUT_MS),
  ]);

  const stateRaw =
    stateSettled.status === "fulfilled" ? parseJsonSafe(stateSettled.value) : null;
  const nodeRaw =
    nodeSettled.status === "fulfilled" ? parseJsonSafe(nodeSettled.value) : null;

  const payload = normalizeSchedulePayload(stateRaw, nodeRaw);
  const latencyMs = Math.max(0, Math.round(performance.now() - startedAt));

  return Response.json(payload, {
    status: payload.ok ? 200 : 503,
    headers: {
      ...BLOOD_RPC_CORS_HEADERS,
      "Cache-Control": payload.ok
        ? "public, s-maxage=2, stale-while-revalidate=5"
        : "no-store",
      "X-Blood-Source": BLOOD_SOURCE_HEADER,
      "X-Blood-Rpc-Calls": "0",
      "X-Blood-Latency-Ms": String(latencyMs),
    },
  });
}
