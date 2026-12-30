import { atNode } from "@/lib/door";
import { isTooMuch } from "@/lib/pace";
import { refuse } from "@/lib/rpc";
import {
  DEFAULT_WS_URL,
  extractSnapshotSlot,
  extractStreamEvents,
  formatSseFrame,
  parseChannels,
} from "@/lib/stream-read";

export const dynamic = "force-dynamic";
export const preferredRegion = ["fra1", "cdg1", "lhr1"];
export const maxDuration = 60;

const NODE_URL = (process.env.NODE_URL ?? "http://127.0.0.1:4790").trim().replace(/\/+$/, "");
const STREAM_RATE_LIMIT = 30;
const POLL_INTERVAL_MS = 400;
const FETCH_TIMEOUT_MS = 2_500;
const KEEPALIVE_MS = 10_000;
const STREAM_WINDOW_MS = 50_000;

function parseSinceSlot(raw: string | null): number {
  if (!raw || !/^\d{1,12}$/.test(raw)) return 0;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : 0;
}

async function fetchNodeJson(path: string, signal: AbortSignal): Promise<Record<string, unknown> | null> {
  if (signal.aborted) return null;
  try {
    const res = await fetch(NODE_URL + path, {
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(FETCH_TIMEOUT_MS)]),
    });
    if (!res.ok) return null;
    const parsed: unknown = await res.json();
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

/**
 * Fetches the latest Blood SVM stream page with zero external RPC calls.
 * Falls back cleanly to `/market/explorer/overview` + `/live` during rolling deploys.
 */
async function askNode(): Promise<Record<string, unknown> | null> {
  const signal = AbortSignal.timeout(2 * FETCH_TIMEOUT_MS);
  const primary = await fetchNodeJson("/market/rpc/stream", signal);
  if (primary) return primary;

  const [overview, live] = await Promise.all([
    fetchNodeJson("/market/explorer/overview", signal),
    fetchNodeJson("/live", signal),
  ]);

  if (!overview && !live) return null;
  if (overview && !live) return overview;
  if (!overview && live) return live;

  // Merge `/live` recent passed blocks only if overview has no blocks yet.
  const hasOverviewBlocks = Array.isArray(overview?.blocks) && overview.blocks.length > 0;
  return {
    ...live,
    ...overview,
    slot: Math.max(extractSnapshotSlot(overview), extractSnapshotSlot(live)),
    blocks: hasOverviewBlocks ? overview?.blocks : (live?.blocks ?? []),
  };
}

let beat: { until: number; page: Promise<Record<string, unknown> | null> } | undefined;
/** What the node says right now. However many streams are open here, it is asked once in a beat. */
function readStreamSnapshot(): Promise<Record<string, unknown> | null> {
  if (!beat || beat.until <= Date.now()) beat = { until: Date.now() + POLL_INTERVAL_MS, page: askNode() };
  return beat.page;
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Live Server-Sent Events (SSE) push stream for Blood Client.
 * Streams verified blocks, swaps, terminal spoofs, SOL fundings, and priority-fee ticks with zero RPC calls.
 */
export async function GET(request: Request) {
  if (isTooMuch(request, "blood-stream", STREAM_RATE_LIMIT)) {
    return refuse("Too many stream connections. Wait a minute.", 429);
  }

  const url = new URL(request.url);
  const channels = parseChannels(url.searchParams.get("channels"));
  const since = parseSinceSlot(url.searchParams.get("since"));
  let lastSlot = since;

  const encoder = new TextEncoder();
  const seenIds = new Set<string>();
  const streamAbort = new AbortController();

  const onRequestAbort = () => streamAbort.abort();
  request.signal.addEventListener("abort", onRequestAbort, { once: true });

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      const startedAt = Date.now();

      const send = (chunk: string): boolean => {
        if (closed || streamAbort.signal.aborted) return false;
        try {
          controller.enqueue(encoder.encode(chunk));
          return true;
        } catch {
          closed = true;
          streamAbort.abort();
          return false;
        }
      };

      const finish = (sendReconnectFrame: boolean) => {
        if (closed) return;
        if (sendReconnectFrame && !streamAbort.signal.aborted) {
          send(
            formatSseFrame("reconnect", {
              reason: "window",
              lastSlot,
              retryMs: 500,
            }),
          );
        }
        closed = true;
        clearInterval(keepaliveTimer);
        clearTimeout(windowTimer);
        request.signal.removeEventListener("abort", onRequestAbort);
        streamAbort.abort();
        try {
          controller.close();
        } catch {
          // Stream already closed by client disconnect.
        }
      };

      streamAbort.signal.addEventListener("abort", () => finish(false), { once: true });

      const keepaliveTimer = setInterval(() => {
        send(": ping\n\n");
      }, KEEPALIVE_MS);

      const windowTimer = setTimeout(() => {
        finish(true);
      }, STREAM_WINDOW_MS);

      // Immediate retry hint and handshake frame.
      send("retry: 1500\n\n");
      send(
        formatSseFrame("hello", {
          connectedAt: startedAt,
          channels: [...channels],
          wsUrl: atNode(DEFAULT_WS_URL),
        }),
      );

      void (async () => {
        while (!closed && !streamAbort.signal.aborted) {
          const tickStart = Date.now();
          if (tickStart - startedAt >= STREAM_WINDOW_MS) {
            finish(true);
            return;
          }

          const snapshot = await readStreamSnapshot();
          if (closed || streamAbort.signal.aborted) return;

          if (snapshot) {
            const snapSlot = extractSnapshotSlot(snapshot);
            if (snapSlot > lastSlot) lastSlot = snapSlot;

            const delta = extractStreamEvents(snapshot, seenIds, channels);
            // Emit oldest-to-newest so clients prepending each frame preserve newest-first order.
            for (let i = delta.length - 1; i >= 0; i--) {
              const ev = delta[i];
              if (ev.slot <= since) continue;
              if (!send(formatSseFrame(ev.channel, ev, ev.id))) return;
            }
          }

          const elapsed = Date.now() - tickStart;
          const remainingWindow = STREAM_WINDOW_MS - (Date.now() - startedAt);
          if (remainingWindow <= 0) {
            finish(true);
            return;
          }
          const waitMs = Math.min(Math.max(POLL_INTERVAL_MS - elapsed, 150), remainingWindow);
          await sleepAbortable(waitMs, streamAbort.signal);
        }
      })();
    },
    cancel() {
      request.signal.removeEventListener("abort", onRequestAbort);
      streamAbort.abort();
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
      "Access-Control-Allow-Origin": "*",
    },
  });
}
