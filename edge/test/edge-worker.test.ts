import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { EdgeCache, type EdgeWaitUntilCtx } from "../src/cache.ts";
import { createEdgeHandler, DEFAULT_ORIGIN_URL, DEFAULT_ORIGIN_WS_URL, MAX_RPC_BODY_BYTES } from "../src/index.ts";
import {
  classifyRpcRequest,
  FAST_REWRITE_THRESHOLD_BYTES,
  rewriteJsonRpcIds,
} from "../src/policy.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const EDGE_ROOT = resolve(__dirname, "..");
const REPO_ROOT = resolve(EDGE_ROOT, "..");

const EDGE_URL = "https://rpc.bloodclient.app/";

interface RecordedOriginCall {
  url: string;
  method: string;
  headers: Headers;
  body: string;
}

function makeRpcRequest(
  payload: unknown,
  options?: {
    url?: string;
    headers?: Record<string, string>;
    colo?: string;
    rawBody?: string;
  },
): Request {
  const headers = new Headers({
    "content-type": "application/json",
    ...(options?.headers ?? {}),
  });
  const body = options?.rawBody ?? JSON.stringify(payload);
  const req = new Request(options?.url ?? EDGE_URL, {
    method: "POST",
    headers,
    body,
  });
  if (options?.colo) {
    Object.defineProperty(req, "cf", {
      value: { colo: options.colo },
      configurable: true,
    });
  }
  return req;
}

function makeWaitUntilCtx(): {
  ctx: EdgeWaitUntilCtx;
  pending: Promise<unknown>[];
  flush(): Promise<void>;
} {
  const pending: Promise<unknown>[] = [];
  const ctx: EdgeWaitUntilCtx = {
    waitUntil(promise: Promise<unknown>) {
      pending.push(Promise.resolve(promise));
    },
  };
  return {
    ctx,
    pending,
    async flush() {
      while (pending.length > 0) {
        const batch = pending.splice(0, pending.length);
        await Promise.allSettled(batch);
      }
    },
  };
}

function jsonOriginResponse(
  payload: unknown,
  options?: {
    status?: number;
    latencyMs?: string;
    source?: string;
    rpcCalls?: string;
  },
): Response {
  const headers = new Headers({
    "content-type": "application/json",
    "x-blood-latency-ms": options?.latencyMs ?? "0.12",
    "x-blood-source": options?.source ?? "blood-state",
    "x-blood-rpc-calls": options?.rpcCalls ?? "0",
  });
  return new Response(JSON.stringify(payload), {
    status: options?.status ?? 200,
    headers,
  });
}

function extractRequestInfo(
  input: string | URL | Request,
  init?: RequestInit,
): { url: string; method: string; headers: Headers; body: string } {
  if (input instanceof Request) {
    return {
      url: input.url,
      method: init?.method ?? input.method,
      headers: new Headers(init?.headers ?? input.headers),
      body: typeof init?.body === "string" ? init.body : "",
    };
  }
  return {
    url: input instanceof URL ? input.href : String(input),
    method: init?.method ?? "GET",
    headers: new Headers(init?.headers),
    body: typeof init?.body === "string" ? init.body : "",
  };
}

// ---------------------------------------------------------------------------
// 1. Instant City-Local OPTIONS Preflight
// ---------------------------------------------------------------------------

test("1. OPTIONS preflight responds 204 city-locally with 0 origin fetches and full CORS/expose headers", async () => {
  let originCalls = 0;
  const handler = createEdgeHandler({
    cache: new EdgeCache(),
    fetcher: (async () => {
      originCalls += 1;
      throw new Error("Origin must never be contacted on OPTIONS preflight");
    }) as typeof fetch,
  });

  const preflight = new Request(EDGE_URL, {
    method: "OPTIONS",
    headers: {
      origin: "https://bloodclient.app",
      "access-control-request-method": "POST",
      "access-control-request-headers": "content-type, x-blood-bypass-cache",
    },
  });
  Object.defineProperty(preflight, "cf", { value: { colo: "FRA" }, configurable: true });

  const res = await handler.fetch(preflight);

  assert.equal(res.status, 204);
  assert.equal(originCalls, 0);
  assert.equal(res.headers.get("access-control-allow-origin"), "*");
  assert.equal(res.headers.get("x-blood-edge-cache"), "PREFLIGHT");
  assert.equal(res.headers.get("x-blood-edge-colo"), "FRA");

  const expose = (res.headers.get("access-control-expose-headers") ?? "").toLowerCase();
  for (const headerName of [
    "x-blood-edge-cache",
    "x-blood-edge-colo",
    "x-blood-origin-ms",
    "x-blood-latency-ms",
    "x-blood-source",
  ]) {
    assert.ok(
      expose.includes(headerName),
      `Access-Control-Expose-Headers must include ${headerName} (got: ${expose})`,
    );
  }
});

// ---------------------------------------------------------------------------
// 2. JSON-RPC id Normalization & Rewriting (Single + Batch)
// ---------------------------------------------------------------------------

test("2. JSON-RPC id normalization & rewriting works across single requests and read-only batches", async () => {
  let nowMs = 1_700_000_000_000;
  const originCalls: RecordedOriginCall[] = [];

  const handler = createEdgeHandler({
    cache: new EdgeCache(),
    now: () => nowMs,
    fetcher: (async (input: string | URL | Request, init?: RequestInit) => {
      const info = extractRequestInfo(input, init);
      originCalls.push(info);
      const parsed = JSON.parse(info.body) as unknown;

      if (Array.isArray(parsed)) {
        const items = parsed as Array<{ id: unknown; method: string }>;
        return jsonOriginResponse(
          items.map((item) => ({
            jsonrpc: "2.0",
            id: item.id,
            result: item.method === "getSlot" ? 360_123_456 : "ok",
          })),
        );
      }

      const single = parsed as { id: unknown; method: string };
      return jsonOriginResponse({
        jsonrpc: "2.0",
        id: single.id,
        result: { value: { blockhash: "EkSnNWid2cvwEVnVx9aBqawnmiCNiDgp3gUdkDPTKN1N" } },
      });
    }) as typeof fetch,
  });

  // Single request 1 (id: 1) -> MISS, 1 origin call
  const r1 = await handler.fetch(
    makeRpcRequest(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "getLatestBlockhash",
        params: [{ commitment: "confirmed", minContextSlot: 100 }],
      },
      { colo: "AMS" },
    ),
  );
  assert.equal(r1.status, 200);
  assert.equal(r1.headers.get("x-blood-edge-cache"), "MISS");
  assert.equal(r1.headers.get("x-blood-edge-colo"), "AMS");
  assert.equal(originCalls.length, 1);
  const b1 = (await r1.json()) as { id: unknown; result: { value: { blockhash: string } } };
  assert.equal(b1.id, 1);

  // Single request 2 (id: "wallet-99", reordered param keys) -> HIT-L1, 0 new origin calls, id rewritten
  nowMs += 20;
  const r2 = await handler.fetch(
    makeRpcRequest(
      {
        jsonrpc: "2.0",
        id: "wallet-99",
        method: "getLatestBlockhash",
        params: [{ minContextSlot: 100, commitment: "confirmed" }],
      },
      { colo: "AMS" },
    ),
  );
  assert.equal(r2.status, 200);
  assert.equal(r2.headers.get("x-blood-edge-cache"), "HIT-L1");
  assert.equal(r2.headers.get("x-blood-origin-ms"), "0.00");
  assert.equal(originCalls.length, 1);
  const b2 = (await r2.json()) as { id: unknown; result: { value: { blockhash: string } } };
  assert.equal(b2.id, "wallet-99");
  assert.equal(b2.result.value.blockhash, b1.result.value.blockhash);

  // Batch request 1 (ids: [10, 20]) -> MISS, originCalls becomes 2
  const batch1 = await handler.fetch(
    makeRpcRequest([
      { jsonrpc: "2.0", id: 10, method: "getSlot", params: [] },
      { jsonrpc: "2.0", id: 20, method: "getHealth", params: [] },
    ]),
  );
  assert.equal(batch1.status, 200);
  assert.equal(batch1.headers.get("x-blood-edge-cache"), "MISS");
  assert.equal(originCalls.length, 2);
  const batchBody1 = (await batch1.json()) as Array<{ id: unknown; result: unknown }>;
  assert.deepEqual(
    batchBody1.map((x) => x.id),
    [10, 20],
  );

  // Batch request 2 (ids: ["a", "b"]) -> HIT-L1, 0 new origin calls, ids rewritten to ["a", "b"]
  nowMs += 20;
  const batch2 = await handler.fetch(
    makeRpcRequest([
      { jsonrpc: "2.0", id: "a", method: "getSlot", params: [] },
      { jsonrpc: "2.0", id: "b", method: "getHealth", params: [] },
    ]),
  );
  assert.equal(batch2.status, 200);
  assert.equal(batch2.headers.get("x-blood-edge-cache"), "HIT-L1");
  assert.equal(originCalls.length, 2);
  const batchBody2 = (await batch2.json()) as Array<{ id: unknown; result: unknown }>;
  assert.deepEqual(
    batchBody2.map((x) => x.id),
    ["a", "b"],
  );
  assert.equal(batchBody2[0].result, 360_123_456);
  assert.equal(batchBody2[1].result, "ok");
});

// ---------------------------------------------------------------------------
// 3. Singleflight Thundering-Herd Coalescing
// ---------------------------------------------------------------------------

test("3. Singleflight coalesces 20 concurrent identical getLatestBlockhash requests into 1 origin fetch with distinct ids", async () => {
  const nowMs = 1_700_000_100_000;
  let originCalls = 0;
  let markOriginStarted!: () => void;
  const originStarted = new Promise<void>((resolveStarted) => {
    markOriginStarted = resolveStarted;
  });
  let releaseOrigin!: () => void;
  const originGate = new Promise<void>((resolveGate) => {
    releaseOrigin = resolveGate;
  });

  const handler = createEdgeHandler({
    cache: new EdgeCache(),
    now: () => nowMs,
    fetcher: (async (_input: string | URL | Request, init?: RequestInit) => {
      originCalls += 1;
      markOriginStarted();
      const body = JSON.parse(String(init?.body ?? "{}")) as { id: unknown };
      await originGate;
      return jsonOriginResponse({
        jsonrpc: "2.0",
        id: body.id,
        result: { value: { blockhash: "CoalescedBlockhash1111111111111111111111111" } },
      });
    }) as typeof fetch,
  });

  const ids = Array.from({ length: 20 }, (_, i) => i + 1);
  const inFlight = ids.map((id) =>
    handler.fetch(
      makeRpcRequest({
        jsonrpc: "2.0",
        id,
        method: "getLatestBlockhash",
        params: [{ commitment: "processed" }],
      }),
    ),
  );

  // Wait until origin fetch is active and all 20 Request body streams have settled into singleflight.
  await originStarted;
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(originCalls, 1, "All 20 concurrent callers must share exactly 1 in-flight origin fetch");

  releaseOrigin();
  const responses = await Promise.all(inFlight);

  assert.equal(originCalls, 1);
  assert.equal(responses.length, 20);

  for (let i = 0; i < ids.length; i += 1) {
    const res = responses[i];
    assert.equal(res.status, 200);
    const json = (await res.json()) as {
      id: number;
      result: { value: { blockhash: string } };
    };
    assert.equal(json.id, ids[i], `Caller ${i} must receive its own matching id ${ids[i]}`);
    assert.equal(json.result.value.blockhash, "CoalescedBlockhash1111111111111111111111111");
  }
});

// ---------------------------------------------------------------------------
// 4. Stale-While-Revalidate (SWR)
// ---------------------------------------------------------------------------

test("4. SWR serves STALE-L1 immediately past freshUntil (+350ms), refreshes via ctx.waitUntil, then serves fresh HIT-L1", async () => {
  let nowMs = 1_700_000_200_000;
  let originCalls = 0;
  let releaseRefresh!: () => void;
  const refreshGate = new Promise<void>((resolveGate) => {
    releaseRefresh = resolveGate;
  });

  const handler = createEdgeHandler({
    cache: new EdgeCache(),
    now: () => nowMs,
    fetcher: (async (_input: string | URL | Request, init?: RequestInit) => {
      originCalls += 1;
      const callNum = originCalls;
      const parsed = JSON.parse(String(init?.body ?? "{}")) as { id: unknown };
      if (callNum === 2) {
        // Hold background SWR refresh open to prove STALE-L1 returned immediately.
        await refreshGate;
      }
      return jsonOriginResponse({
        jsonrpc: "2.0",
        id: parsed.id,
        result: { value: { blockhash: callNum === 1 ? "BlockhashV1" : "BlockhashV2" } },
      });
    }) as typeof fetch,
  });

  const { ctx, pending, flush } = makeWaitUntilCtx();

  // Cold miss populates L1 (slot-hot: swrMs = 300, staleMs = 1200)
  const r1 = await handler.fetch(
    makeRpcRequest({ jsonrpc: "2.0", id: "req-1", method: "getLatestBlockhash", params: [] }),
    undefined,
    ctx,
  );
  assert.equal(r1.headers.get("x-blood-edge-cache"), "MISS");
  assert.equal(originCalls, 1);
  assert.equal(((await r1.json()) as { result: { value: { blockhash: string } } }).result.value.blockhash, "BlockhashV1");

  // Advance +350 ms -> past freshUntil (+300 ms), inside staleUntil (+1200 ms)
  nowMs += 350;
  const r2 = await handler.fetch(
    makeRpcRequest({ jsonrpc: "2.0", id: "req-2", method: "getLatestBlockhash", params: [] }),
    undefined,
    ctx,
  );
  // Returned immediately BEFORE releaseRefresh()!
  assert.equal(r2.status, 200);
  assert.equal(r2.headers.get("x-blood-edge-cache"), "STALE-L1");
  const b2 = (await r2.json()) as { id: string; result: { value: { blockhash: string } } };
  assert.equal(b2.id, "req-2");
  assert.equal(b2.result.value.blockhash, "BlockhashV1");
  assert.equal(originCalls, 2, "SWR must kick off background origin refresh");
  assert.ok(pending.length >= 1, "Background SWR refresh must be registered with ctx.waitUntil");

  // Complete background refresh and flush waitUntil
  releaseRefresh();
  await flush();

  // Next call hits fresh updated BlockhashV2 from L1 with 0 new origin calls
  nowMs += 10;
  const r3 = await handler.fetch(
    makeRpcRequest({ jsonrpc: "2.0", id: "req-3", method: "getLatestBlockhash", params: [] }),
    undefined,
    ctx,
  );
  assert.equal(r3.status, 200);
  assert.equal(r3.headers.get("x-blood-edge-cache"), "HIT-L1");
  assert.equal(originCalls, 2);
  const b3 = (await r3.json()) as { id: string; result: { value: { blockhash: string } } };
  assert.equal(b3.id, "req-3");
  assert.equal(b3.result.value.blockhash, "BlockhashV2");
});

// ---------------------------------------------------------------------------
// 5. Never-Cache Guards (Writes, JSON-RPC Errors, HTTP 500, Nulls vs Immutable)
// ---------------------------------------------------------------------------

test("5. Never-cache guards protect writes, JSON-RPC errors, HTTP 500s, and null getTransaction/getBlock while caching immutable non-null results", async () => {
  let nowMs = 1_700_000_300_000;
  const callsByMethod = new Map<string, number>();

  const handler = createEdgeHandler({
    cache: new EdgeCache(),
    now: () => nowMs,
    fetcher: (async (_input: string | URL | Request, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body ?? "{}")) as {
        id: unknown;
        method: string;
        params?: unknown[];
      };
      const count = (callsByMethod.get(parsed.method) ?? 0) + 1;
      callsByMethod.set(parsed.method, count);

      if (parsed.method === "sendTransaction" || parsed.method === "sendBundle") {
        return jsonOriginResponse({ jsonrpc: "2.0", id: parsed.id, result: `sig-${count}` });
      }
      if (parsed.method === "simulateTransaction") {
        return jsonOriginResponse({ jsonrpc: "2.0", id: parsed.id, result: { value: { err: null, logs: [] } } });
      }
      if (parsed.method === "getSlot") {
        return jsonOriginResponse({
          jsonrpc: "2.0",
          id: parsed.id,
          error: { code: -32005, message: "Node is behind by 12 slots" },
        });
      }
      if (parsed.method === "getEpochInfo") {
        return jsonOriginResponse(
          { jsonrpc: "2.0", id: parsed.id, error: { code: -32000, message: "Internal Server Error" } },
          { status: 500 },
        );
      }
      if (parsed.method === "getTransaction") {
        const sig = String(parsed.params?.[0] ?? "");
        if (sig === "pending-sig") {
          return jsonOriginResponse({ jsonrpc: "2.0", id: parsed.id, result: null });
        }
        return jsonOriginResponse({
          jsonrpc: "2.0",
          id: parsed.id,
          result: { slot: 350_000_001, meta: { err: null } },
        });
      }
      if (parsed.method === "getBlock") {
        const slot = Number(parsed.params?.[0] ?? 0);
        if (slot === 999_999_999) {
          return jsonOriginResponse({ jsonrpc: "2.0", id: parsed.id, result: null });
        }
        return jsonOriginResponse({
          jsonrpc: "2.0",
          id: parsed.id,
          result: { blockhash: "ImmutableBlockhash", parentSlot: slot - 1 },
        });
      }
      return jsonOriginResponse({ jsonrpc: "2.0", id: parsed.id, result: "ok" });
    }) as typeof fetch,
  });

  // 5a. Write & simulation methods ALWAYS BYPASS on every call
  for (const writeMethod of ["sendTransaction", "sendBundle", "simulateTransaction"] as const) {
    const a = await handler.fetch(makeRpcRequest({ jsonrpc: "2.0", id: 1, method: writeMethod, params: ["AQAB"] }));
    const b = await handler.fetch(makeRpcRequest({ jsonrpc: "2.0", id: 2, method: writeMethod, params: ["AQAB"] }));
    assert.equal(a.headers.get("x-blood-edge-cache"), "BYPASS", `${writeMethod} #1 must BYPASS`);
    assert.equal(b.headers.get("x-blood-edge-cache"), "BYPASS", `${writeMethod} #2 must BYPASS`);
    assert.equal(callsByMethod.get(writeMethod), 2, `${writeMethod} must hit origin on every call`);
  }

  // 5b. JSON-RPC { error: { code: -32005, ... } } is NEVER cached
  const err1 = await handler.fetch(makeRpcRequest({ jsonrpc: "2.0", id: 1, method: "getSlot", params: [] }));
  const err2 = await handler.fetch(makeRpcRequest({ jsonrpc: "2.0", id: 2, method: "getSlot", params: [] }));
  assert.equal(err1.status, 200);
  assert.equal(err1.headers.get("x-blood-edge-cache"), "MISS");
  assert.equal(err2.headers.get("x-blood-edge-cache"), "MISS");
  assert.equal(callsByMethod.get("getSlot"), 2);

  // 5c. HTTP 500 is NEVER cached
  const h1 = await handler.fetch(makeRpcRequest({ jsonrpc: "2.0", id: 1, method: "getEpochInfo", params: [] }));
  const h2 = await handler.fetch(makeRpcRequest({ jsonrpc: "2.0", id: 2, method: "getEpochInfo", params: [] }));
  assert.equal(h1.status, 500);
  assert.equal(h2.status, 500);
  assert.equal(h1.headers.get("x-blood-edge-cache"), "MISS");
  assert.equal(h2.headers.get("x-blood-edge-cache"), "MISS");
  assert.equal(callsByMethod.get("getEpochInfo"), 2);

  // 5d. getTransaction / getBlock returning { result: null } are NEVER cached
  const txNull1 = await handler.fetch(
    makeRpcRequest({ jsonrpc: "2.0", id: 1, method: "getTransaction", params: ["pending-sig"] }),
  );
  const txNull2 = await handler.fetch(
    makeRpcRequest({ jsonrpc: "2.0", id: 2, method: "getTransaction", params: ["pending-sig"] }),
  );
  assert.equal(txNull1.headers.get("x-blood-edge-cache"), "MISS");
  assert.equal(txNull2.headers.get("x-blood-edge-cache"), "MISS");
  assert.equal(((await txNull2.json()) as { result: unknown }).result, null);

  const blkNull1 = await handler.fetch(
    makeRpcRequest({ jsonrpc: "2.0", id: 1, method: "getBlock", params: [999_999_999] }),
  );
  const blkNull2 = await handler.fetch(
    makeRpcRequest({ jsonrpc: "2.0", id: 2, method: "getBlock", params: [999_999_999] }),
  );
  assert.equal(blkNull1.headers.get("x-blood-edge-cache"), "MISS");
  assert.equal(blkNull2.headers.get("x-blood-edge-cache"), "MISS");
  assert.equal(callsByMethod.get("getTransaction"), 2);
  assert.equal(callsByMethod.get("getBlock"), 2);

  // 5e. Non-null getTransaction & getBlock ARE cached with Tier C immutable (60s fresh / 24h L2)
  const txPolicy = classifyRpcRequest(
    JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getTransaction", params: ["finalized-sig"] }),
    new Headers(),
    nowMs,
  );
  assert.equal(txPolicy.tier, "immutable");
  assert.equal(txPolicy.swrMs, 60_000);
  assert.equal(txPolicy.l2MaxAgeSec, 86_400);

  const blkPolicy = classifyRpcRequest(
    JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getBlock", params: [350_000_001] }),
    new Headers(),
    nowMs,
  );
  assert.equal(blkPolicy.tier, "immutable");
  assert.equal(blkPolicy.swrMs, 60_000);
  assert.equal(blkPolicy.l2MaxAgeSec, 86_400);

  const txHit1 = await handler.fetch(
    makeRpcRequest({ jsonrpc: "2.0", id: "tx-1", method: "getTransaction", params: ["finalized-sig"] }),
  );
  const blkHit1 = await handler.fetch(
    makeRpcRequest({ jsonrpc: "2.0", id: "blk-1", method: "getBlock", params: [350_000_001] }),
  );
  assert.equal(txHit1.headers.get("x-blood-edge-cache"), "MISS");
  assert.equal(blkHit1.headers.get("x-blood-edge-cache"), "MISS");

  // Even 30 seconds later, Tier C immutable entries are still fresh HIT-L1
  nowMs += 30_000;
  const txHit2 = await handler.fetch(
    makeRpcRequest({ jsonrpc: "2.0", id: "tx-2", method: "getTransaction", params: ["finalized-sig"] }),
  );
  const blkHit2 = await handler.fetch(
    makeRpcRequest({ jsonrpc: "2.0", id: "blk-2", method: "getBlock", params: [350_000_001] }),
  );
  assert.equal(txHit2.headers.get("x-blood-edge-cache"), "HIT-L1");
  assert.equal(blkHit2.headers.get("x-blood-edge-cache"), "HIT-L1");
  assert.equal(((await txHit2.json()) as { id: string }).id, "tx-2");
  assert.equal(((await blkHit2.json()) as { id: string }).id, "blk-2");
  assert.equal(callsByMethod.get("getTransaction"), 3);
  assert.equal(callsByMethod.get("getBlock"), 3);
});

// ---------------------------------------------------------------------------
// 6. Post-Write 2.5 s Consistency Bypass
// ---------------------------------------------------------------------------

test("6. Post-write 2.5s consistency bypass: sendTransaction sets blood_w cookie + x-blood-write-ts, bypasses getBalance immediately, and resumes caching after +3000ms", async () => {
  let nowMs = 1_700_000_400_000;
  let balanceLamports = 1_000_000_000;
  let balanceOriginCalls = 0;

  const handler = createEdgeHandler({
    cache: new EdgeCache(),
    now: () => nowMs,
    fetcher: (async (_input: string | URL | Request, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body ?? "{}")) as {
        id: unknown;
        method: string;
        params?: unknown[];
      };
      if (parsed.method === "sendTransaction") {
        if (parsed.params?.[0] === "bad-tx") {
          return jsonOriginResponse({
            jsonrpc: "2.0",
            id: parsed.id,
            error: { code: -32002, message: "Transaction simulation failed" },
          });
        }
        balanceLamports = 2_500_000_000;
        return jsonOriginResponse({
          jsonrpc: "2.0",
          id: parsed.id,
          result: "5ConfirmedTxSignature11111111111111111111111111111111",
        });
      }
      if (parsed.method === "getBalance") {
        balanceOriginCalls += 1;
        return jsonOriginResponse({
          jsonrpc: "2.0",
          id: parsed.id,
          result: { context: { slot: 360_000_000 }, value: balanceLamports },
        });
      }
      return jsonOriginResponse({ jsonrpc: "2.0", id: parsed.id, result: "ok" });
    }) as typeof fetch,
  });

  const balancePayload = (id: string) => ({
    jsonrpc: "2.0",
    id,
    method: "getBalance",
    params: ["11111111111111111111111111111111"],
  });

  // Pre-warm getBalance in L1 with the pre-write balance (1 SOL)
  const warmRes = await handler.fetch(makeRpcRequest(balancePayload("warm")));
  assert.equal(warmRes.headers.get("x-blood-edge-cache"), "MISS");
  assert.equal(balanceOriginCalls, 1);

  // Failed sendTransaction (JSON-RPC error) must NOT emit x-blood-write-ts or Set-Cookie
  const failedWriteRes = await handler.fetch(
    makeRpcRequest({ jsonrpc: "2.0", id: "tx-fail", method: "sendTransaction", params: ["bad-tx"] }),
  );
  assert.equal(failedWriteRes.headers.get("x-blood-edge-cache"), "BYPASS");
  assert.equal(failedWriteRes.headers.get("x-blood-write-ts"), null);
  assert.equal(failedWriteRes.headers.get("set-cookie"), null);

  // Submit sendTransaction -> emits x-blood-write-ts and Set-Cookie: blood_w=...
  const writeRes = await handler.fetch(
    makeRpcRequest({ jsonrpc: "2.0", id: "tx-send", method: "sendTransaction", params: ["base64tx"] }),
  );
  assert.equal(writeRes.status, 200);
  assert.equal(writeRes.headers.get("x-blood-edge-cache"), "BYPASS");

  const writeTs = writeRes.headers.get("x-blood-write-ts");
  assert.equal(writeTs, String(nowMs), "Successful sendTransaction must emit x-blood-write-ts");

  const setCookie = writeRes.headers.get("set-cookie") ?? "";
  assert.ok(
    setCookie.includes(`blood_w=${nowMs}`),
    `Successful sendTransaction must emit Set-Cookie: blood_w=${nowMs} (got: ${setCookie})`,
  );

  // Immediate follow-up getBalance with Cookie: blood_w=... -> BYPASS and live 2.5 SOL
  nowMs += 50;
  const byCookie = await handler.fetch(
    makeRpcRequest(balancePayload("after-cookie"), {
      headers: { cookie: `blood_w=${writeTs}` },
    }),
  );
  assert.equal(byCookie.headers.get("x-blood-edge-cache"), "BYPASS");
  assert.equal(balanceOriginCalls, 2);
  assert.equal(((await byCookie.json()) as { result: { value: number } }).result.value, 2_500_000_000);

  // Immediate follow-up with x-blood-bypass-cache: 1 -> BYPASS
  const byExplicitHeader = await handler.fetch(
    makeRpcRequest(balancePayload("after-bypass-hdr"), {
      headers: { "x-blood-bypass-cache": "1" },
    }),
  );
  assert.equal(byExplicitHeader.headers.get("x-blood-edge-cache"), "BYPASS");
  assert.equal(balanceOriginCalls, 3);

  // Immediate follow-up with x-blood-after-write -> BYPASS
  const byAfterWriteHeader = await handler.fetch(
    makeRpcRequest(balancePayload("after-write-hdr"), {
      headers: { "x-blood-after-write": writeTs! },
    }),
  );
  assert.equal(byAfterWriteHeader.headers.get("x-blood-edge-cache"), "BYPASS");
  assert.equal(balanceOriginCalls, 4);

  // Advance +3,000 ms (past the 2,500 ms post-write window) -> resumes edge caching even with old cookie
  nowMs += 3_000;
  const postWindow1 = await handler.fetch(
    makeRpcRequest(balancePayload("post-window-1"), {
      headers: { cookie: `blood_w=${writeTs}` },
    }),
  );
  assert.equal(
    postWindow1.headers.get("x-blood-edge-cache"),
    "MISS",
    "After +3000ms, expired pre-write entry should MISS and repopulate cache instead of BYPASS",
  );
  assert.equal(balanceOriginCalls, 5);

  nowMs += 20;
  const postWindow2 = await handler.fetch(
    makeRpcRequest(balancePayload("post-window-2"), {
      headers: { cookie: `blood_w=${writeTs}` },
    }),
  );
  assert.equal(
    postWindow2.headers.get("x-blood-edge-cache"),
    "HIT-L1",
    "Subsequent getBalance after +3000ms must hit Edge L1 cache",
  );
  assert.equal(balanceOriginCalls, 5);
  assert.equal(((await postWindow2.json()) as { id: string }).id, "post-window-2");
});

// ---------------------------------------------------------------------------
// 7. Mixed Batch Safety
// ---------------------------------------------------------------------------

test("7. Mixed batch [getSlot, sendTransaction] always BYPASSES, while read-only batch [getSlot, getHealth] caches cleanly", async () => {
  let nowMs = 1_700_000_500_000;
  let originCalls = 0;

  const handler = createEdgeHandler({
    cache: new EdgeCache(),
    now: () => nowMs,
    fetcher: (async (_input: string | URL | Request, init?: RequestInit) => {
      originCalls += 1;
      const items = JSON.parse(String(init?.body ?? "[]")) as Array<{ id: unknown; method: string }>;
      return jsonOriginResponse(
        items.map((item) => ({
          jsonrpc: "2.0",
          id: item.id,
          result:
            item.method === "getSlot"
              ? 361_000_000
              : item.method === "sendTransaction"
                ? `tx-sig-${originCalls}`
                : "ok",
        })),
      );
    }) as typeof fetch,
  });

  // Mixed batch MUST BYPASS on every call
  const mixedPayload = [
    { jsonrpc: "2.0", id: 1, method: "getSlot", params: [] },
    { jsonrpc: "2.0", id: 2, method: "sendTransaction", params: ["AQAB"] },
  ];
  const m1 = await handler.fetch(makeRpcRequest(mixedPayload));
  const m2 = await handler.fetch(makeRpcRequest(mixedPayload));
  assert.equal(m1.status, 200);
  assert.equal(m2.status, 200);
  assert.equal(m1.headers.get("x-blood-edge-cache"), "BYPASS");
  assert.equal(m2.headers.get("x-blood-edge-cache"), "BYPASS");
  assert.equal(originCalls, 2);

  // Read-only batch caches cleanly
  const readBatch1 = await handler.fetch(
    makeRpcRequest([
      { jsonrpc: "2.0", id: 101, method: "getSlot", params: [] },
      { jsonrpc: "2.0", id: 102, method: "getHealth", params: [] },
    ]),
  );
  assert.equal(readBatch1.headers.get("x-blood-edge-cache"), "MISS");
  assert.equal(originCalls, 3);

  nowMs += 25;
  const readBatch2 = await handler.fetch(
    makeRpcRequest([
      { jsonrpc: "2.0", id: "slot-hit", method: "getSlot", params: [] },
      { jsonrpc: "2.0", id: "health-hit", method: "getHealth", params: [] },
    ]),
  );
  assert.equal(readBatch2.headers.get("x-blood-edge-cache"), "HIT-L1");
  assert.equal(originCalls, 3);
  const body = (await readBatch2.json()) as Array<{ id: string; result: unknown }>;
  assert.deepEqual(
    body.map((item) => item.id),
    ["slot-hit", "health-hit"],
  );
});

// ---------------------------------------------------------------------------
// 8. WebSocket Upgrade Passthrough
// ---------------------------------------------------------------------------

test("8. WebSocket Upgrade on GET / and GET /ws forwards directly to ORIGIN_WS_URL without JSON parsing", async () => {
  const forwarded: Array<{ targetUrl: string; upgrade: string | null; wsKey: string | null; method: string }> = [];

  const handler = createEdgeHandler({
    cache: new EdgeCache(),
    fetcher: (async (input: string | URL | Request, init?: RequestInit) => {
      const targetUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const upstreamReq = init instanceof Request ? init : null;
      const headers = upstreamReq ? upstreamReq.headers : new Headers(init?.headers);
      forwarded.push({
        targetUrl,
        upgrade: headers.get("upgrade"),
        wsKey: headers.get("sec-websocket-key"),
        method: upstreamReq ? upstreamReq.method : (init?.method ?? "GET"),
      });
      // Standard Response in Node cannot construct status 101, so return a 200 sentinel
      // confirming raw passthrough response delivery without Worker mutation.
      return new Response("ws-upstream-passthrough", {
        status: 200,
        headers: { "x-origin-ws-ok": "1" },
      });
    }) as typeof fetch,
  });

  // GET / with Upgrade: websocket -> default ORIGIN_WS_URL
  const wsRootReq = new Request("https://rpc.bloodclient.app/", {
    method: "GET",
    headers: {
      Upgrade: "websocket",
      Connection: "Upgrade",
      "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
      "Sec-WebSocket-Version": "13",
    },
  });
  const wsRootRes = await handler.fetch(wsRootReq);
  assert.equal(wsRootRes.headers.get("x-origin-ws-ok"), "1");
  assert.equal(await wsRootRes.text(), "ws-upstream-passthrough");

  // GET /ws with Upgrade: websocket + explicit env.ORIGIN_WS_URL
  const wsPathReq = new Request("https://rpc.bloodclient.app/ws", {
    method: "GET",
    headers: {
      Upgrade: "WebSocket",
      Connection: "Upgrade",
      "Sec-WebSocket-Key": "c2Vjb25kLXdzLWtleQ==",
      "Sec-WebSocket-Version": "13",
    },
  });
  const wsPathRes = await handler.fetch(wsPathReq, {
    ORIGIN_URL: DEFAULT_ORIGIN_URL,
    ORIGIN_WS_URL: DEFAULT_ORIGIN_WS_URL,
  });
  assert.equal(wsPathRes.headers.get("x-origin-ws-ok"), "1");
  assert.equal(await wsPathRes.text(), "ws-upstream-passthrough");

  assert.equal(forwarded.length, 2);
  assert.equal(forwarded[0].targetUrl, "https://node.bloodclient.app/state/ws");
  assert.equal(forwarded[0].upgrade?.toLowerCase(), "websocket");
  assert.equal(forwarded[0].wsKey, "dGhlIHNhbXBsZSBub25jZQ==");

  assert.equal(forwarded[1].targetUrl, "https://node.bloodclient.app/state/ws");
  assert.equal(forwarded[1].upgrade?.toLowerCase(), "websocket");
  assert.equal(forwarded[1].wsKey, "c2Vjb25kLXdzLWtleQ==");
});

// ---------------------------------------------------------------------------
// 9. Stale-On-Error Resilience
// ---------------------------------------------------------------------------

test("9. Stale-On-Error serves cached L1 entry within <=10s grace when origin returns 503 or throws, and returns 502 past grace", async () => {
  let nowMs = 1_700_000_600_000;
  let mode: "ok" | "503" | "throw" = "ok";
  let originCalls = 0;

  const handler = createEdgeHandler({
    cache: new EdgeCache(),
    now: () => nowMs,
    fetcher: (async (_input: string | URL | Request, init?: RequestInit) => {
      originCalls += 1;
      if (mode === "throw") {
        throw new Error("Simulated upstream socket timeout");
      }
      if (mode === "503") {
        return new Response("Service Unavailable", { status: 503, headers: { "content-type": "text/plain" } });
      }
      const parsed = JSON.parse(String(init?.body ?? "{}")) as { id: unknown };
      return jsonOriginResponse({ jsonrpc: "2.0", id: parsed.id, result: 365_000_777 });
    }) as typeof fetch,
  });

  // Prime L1 entry (slot-hot: swrMs = 300, staleMs = 1200, EXPIRED grace = 10_000 past staleUntil)
  const prime = await handler.fetch(makeRpcRequest({ jsonrpc: "2.0", id: 1, method: "getSlot", params: [] }));
  assert.equal(prime.status, 200);
  assert.equal(prime.headers.get("x-blood-edge-cache"), "MISS");
  assert.equal(originCalls, 1);

  // Move into EXPIRED window: +2,000 ms (past staleUntil +1,200 ms, within <=10 s grace)
  nowMs += 2_000;
  mode = "503";
  const on503 = await handler.fetch(makeRpcRequest({ jsonrpc: "2.0", id: "client-503", method: "getSlot", params: [] }));
  assert.equal(on503.status, 200);
  assert.equal(on503.headers.get("x-blood-edge-cache"), "STALE-ON-ERROR");
  assert.equal(originCalls, 2);
  const body503 = (await on503.json()) as { id: string; result: number };
  assert.equal(body503.id, "client-503");
  assert.equal(body503.result, 365_000_777);

  // Still within <=10 s grace: origin throws network error -> STALE-ON-ERROR
  nowMs += 3_000;
  mode = "throw";
  const onThrow = await handler.fetch(
    makeRpcRequest({ jsonrpc: "2.0", id: "client-throw", method: "getSlot", params: [] }),
  );
  assert.equal(onThrow.status, 200);
  assert.equal(onThrow.headers.get("x-blood-edge-cache"), "STALE-ON-ERROR");
  assert.equal(originCalls, 3);
  const bodyThrow = (await onThrow.json()) as { id: string; result: number };
  assert.equal(bodyThrow.id, "client-throw");
  assert.equal(bodyThrow.result, 365_000_777);

  // Advance past staleUntil + 10_000 ms grace -> entry evicted, origin throw returns 502 JSON-RPC error
  nowMs += 10_000;
  const pastGrace = await handler.fetch(
    makeRpcRequest({ jsonrpc: "2.0", id: "client-502", method: "getSlot", params: [] }),
  );
  assert.equal(pastGrace.status, 502);
  assert.equal(pastGrace.headers.get("x-blood-edge-cache"), "MISS");
  const body502 = (await pastGrace.json()) as { id: string; error: { code: number } };
  assert.equal(body502.id, "client-502");
  assert.equal(body502.error.code, -32000);
});

// ---------------------------------------------------------------------------
// 10. Bounded Memory Eviction + Malformed JSON + Oversized Body (>1 MiB -> 413)
// ---------------------------------------------------------------------------

test("10. EdgeCache evicts oldest entries cleanly, malformed JSON passes safely without crashing, and >1 MiB POST returns 413", async () => {
  // 10a. Bounded LRU/oldest eviction by maxEntries and maxBytes
  const now = 1_700_000_700_000;
  const smallCache = new EdgeCache({ maxEntries: 3, maxBytes: 1024 });
  const makeEntry = (body: string) => ({
    body,
    status: 200,
    contentType: "application/json",
    fetchedAt: now,
    freshUntil: now + 5_000,
    staleUntil: now + 10_000,
    originLatencyMs: "0.05",
    originSource: "blood-state",
  });

  smallCache.setL1("k1", makeEntry('{"v":1}'));
  smallCache.setL1("k2", makeEntry('{"v":2}'));
  smallCache.setL1("k3", makeEntry('{"v":3}'));
  assert.equal(smallCache.stats().entries, 3);

  // Touch k1 so k2 becomes the oldest LRU entry
  assert.equal(smallCache.getL1("k1", now).state, "HIT");

  // Insert k4 -> k2 is evicted, k1/k3/k4 retained
  smallCache.setL1("k4", makeEntry('{"v":4}'));
  assert.equal(smallCache.stats().entries, 3);
  assert.equal(smallCache.getL1("k2", now).state, "MISS");
  assert.equal(smallCache.getL1("k1", now).state, "HIT");
  assert.equal(smallCache.getL1("k3", now).state, "HIT");
  assert.equal(smallCache.getL1("k4", now).state, "HIT");

  // maxBytes eviction test
  const byteBoundedCache = new EdgeCache({ maxEntries: 10, maxBytes: 40, maxEntryBytes: 30 });
  byteBoundedCache.setL1("a", makeEntry("12345678901234567890")); // 20 bytes
  byteBoundedCache.setL1("b", makeEntry("12345678901234567890")); // 20 bytes (total 40)
  byteBoundedCache.setL1("c", makeEntry("12345678901234567890")); // 20 bytes -> evicts "a"
  assert.equal(byteBoundedCache.getL1("a", now).state, "MISS");
  assert.equal(byteBoundedCache.getL1("b", now).state, "HIT");
  assert.equal(byteBoundedCache.getL1("c", now).state, "HIT");
  assert.ok(byteBoundedCache.stats().bytes <= 40);

  // 10b. Malformed JSON passes safely to origin (BYPASS) without throwing
  let originCalls = 0;
  const handler = createEdgeHandler({
    cache: new EdgeCache(),
    now: () => now,
    fetcher: (async (_input: string | URL | Request, init?: RequestInit) => {
      originCalls += 1;
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "Parse error" },
          echoLen: String(init?.body ?? "").length,
        }),
        { status: 400, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch,
  });

  const malformed = await handler.fetch(
    makeRpcRequest(null, { rawBody: '{"jsonrpc":"2.0", broken_json' }),
  );
  assert.equal(malformed.status, 400);
  assert.equal(malformed.headers.get("x-blood-edge-cache"), "BYPASS");
  assert.equal(malformed.headers.get("access-control-allow-origin"), "*");
  assert.equal(originCalls, 1);

  // 10c. Oversized body (>1 MiB) returns 413 Payload Too Large with 0 origin calls
  const oversizedString = "x".repeat(MAX_RPC_BODY_BYTES + 128);
  const oversizedRes = await handler.fetch(
    makeRpcRequest(null, { rawBody: oversizedString }),
  );
  assert.equal(oversizedRes.status, 413);
  assert.equal(oversizedRes.headers.get("x-blood-edge-cache"), "BYPASS");
  assert.equal(oversizedRes.headers.get("access-control-allow-origin"), "*");
  assert.equal(originCalls, 1, "Oversized >1 MiB body must be rejected before calling origin");
  const oversizedJson = (await oversizedRes.json()) as { error: { code: number; message: string } };
  assert.equal(oversizedJson.error.code, -32600);

  // Also verify Content-Length header fast-reject > 1 MiB
  const headerOversizedReq = new Request(EDGE_URL, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "content-length": String(MAX_RPC_BODY_BYTES + 1),
    },
    body: "{}",
  });
  const headerOversizedRes = await handler.fetch(headerOversizedReq);
  assert.equal(headerOversizedRes.status, 413);
  assert.equal(originCalls, 1);
});

// ---------------------------------------------------------------------------
// 11. L2 PoP Cache (caches.default) Hit + Promotion to L1 & Security Hygiene
// ---------------------------------------------------------------------------

test("11. L2 caches.default is used ONLY for immutable entries (>=60s) and skipped completely for slot-hot & account-read misses", async () => {
  const nowMs = 1_700_000_800_000;
  const l2Store = new Map<string, Response>();
  let l2MatchCalls = 0;
  let l2PutCalls = 0;
  const globalRecord = globalThis as unknown as {
    caches?: { default?: { match(k: string): Promise<Response | undefined>; put(k: string, r: Response): Promise<void> } };
  };
  const previousCaches = globalRecord.caches;

  globalRecord.caches = {
    default: {
      async match(key: string) {
        l2MatchCalls += 1;
        const hit = l2Store.get(key);
        return hit ? hit.clone() : undefined;
      },
      async put(key: string, response: Response) {
        l2PutCalls += 1;
        l2Store.set(key, response.clone());
      },
    },
  };

  try {
    let originCalls = 0;
    const fetcher = (async (_input: string | URL | Request, init?: RequestInit) => {
      originCalls += 1;
      const parsed = JSON.parse(String(init?.body ?? "{}")) as { id: unknown; method: string };
      if (parsed.method === "getSlot") {
        return jsonOriginResponse({ jsonrpc: "2.0", id: parsed.id, result: 370_000_000 });
      }
      if (parsed.method === "getBalance") {
        return jsonOriginResponse({
          jsonrpc: "2.0",
          id: parsed.id,
          result: { context: { slot: 370_000_000 }, value: 4_200_000_000 },
        });
      }
      return jsonOriginResponse({
        jsonrpc: "2.0",
        id: parsed.id,
        result: { slot: 350_123_456, meta: { err: null }, transaction: { signatures: ["sig-imm"] } },
      });
    }) as typeof fetch;

    const { ctx, flush } = makeWaitUntilCtx();

    // 11a. slot-hot (getSlot) & account-read (getBalance) MUST skip L2 completely (0 match, 0 put)
    const isolateHot = createEdgeHandler({ cache: new EdgeCache(), fetcher, now: () => nowMs });
    const slotRes = await isolateHot.fetch(
      makeRpcRequest({ jsonrpc: "2.0", id: "slot-1", method: "getSlot", params: [] }),
      undefined,
      ctx,
    );
    const balRes = await isolateHot.fetch(
      makeRpcRequest({
        jsonrpc: "2.0",
        id: "bal-1",
        method: "getBalance",
        params: ["11111111111111111111111111111111"],
      }),
      undefined,
      ctx,
    );
    await flush();
    assert.equal(slotRes.headers.get("x-blood-edge-cache"), "MISS");
    assert.equal(balRes.headers.get("x-blood-edge-cache"), "MISS");
    assert.equal(originCalls, 2);
    assert.equal(l2MatchCalls, 0, "slot-hot & account-read must NEVER query caches.default on L1 miss");
    assert.equal(l2PutCalls, 0, "slot-hot & account-read must NEVER write to caches.default");
    assert.equal(l2Store.size, 0);

    // 11b. immutable (getTransaction, l2MaxAgeSec = 86400) warms L1 and writes L2
    const isolateA = createEdgeHandler({ cache: new EdgeCache(), fetcher, now: () => nowMs });
    const rA = await isolateA.fetch(
      makeRpcRequest({ jsonrpc: "2.0", id: "iso-a", method: "getTransaction", params: ["sig-imm"] }),
      undefined,
      ctx,
    );
    assert.equal(rA.headers.get("x-blood-edge-cache"), "MISS");
    assert.equal(originCalls, 3);
    await flush();
    assert.equal(l2MatchCalls, 1, "immutable miss checks L2 once");
    assert.equal(l2PutCalls, 1, "immutable non-null response populates L2");
    assert.equal(l2Store.size, 1);

    // Isolate B starts with empty L1 -> hits L2 (HIT-L2), 0 origin calls, rewrites id, promotes to L1
    const isolateB = createEdgeHandler({ cache: new EdgeCache(), fetcher, now: () => nowMs + 50 });
    const rB1 = await isolateB.fetch(
      makeRpcRequest({ jsonrpc: "2.0", id: "iso-b-1", method: "getTransaction", params: ["sig-imm"] }),
    );
    assert.equal(rB1.status, 200);
    assert.equal(rB1.headers.get("x-blood-edge-cache"), "HIT-L2");
    assert.equal(rB1.headers.get("x-blood-origin-ms"), "0.00");
    assert.equal(originCalls, 3);
    assert.equal(((await rB1.json()) as { id: string }).id, "iso-b-1");

    // Second call on Isolate B hits promoted L1 directly without hitting L2 again
    const rB2 = await isolateB.fetch(
      makeRpcRequest({ jsonrpc: "2.0", id: "iso-b-2", method: "getTransaction", params: ["sig-imm"] }),
    );
    assert.equal(rB2.headers.get("x-blood-edge-cache"), "HIT-L1");
    assert.equal(originCalls, 3);
    assert.equal(l2MatchCalls, 2);
    assert.equal(((await rB2.json()) as { id: string }).id, "iso-b-2");
  } finally {
    if (previousCaches === undefined) {
      delete globalRecord.caches;
    } else {
      globalRecord.caches = previousCaches;
    }
  }
});

// ---------------------------------------------------------------------------
// 13. HTTP/3 0-RTT GET /v1/* Forwarding, L1 SWR, and Immutable L2 Caching
// ---------------------------------------------------------------------------

test("13. GET /v1/* routes forward cleanly to /state/v1/* with L1 SWR on hot routes and L2 immutable caching on non-null /v1/tx & /v1/block", async () => {
  let nowMs = 1_700_000_900_000;
  const l2Store = new Map<string, Response>();
  let l2MatchCalls = 0;
  let l2PutCalls = 0;
  const globalRecord = globalThis as unknown as {
    caches?: { default?: { match(k: string): Promise<Response | undefined>; put(k: string, r: Response): Promise<void> } };
  };
  const previousCaches = globalRecord.caches;

  globalRecord.caches = {
    default: {
      async match(key: string) {
        l2MatchCalls += 1;
        const hit = l2Store.get(key);
        return hit ? hit.clone() : undefined;
      },
      async put(key: string, response: Response) {
        l2PutCalls += 1;
        l2Store.set(key, response.clone());
      },
    },
  };

  try {
    const requestedUrls: string[] = [];
    let slotVersion = 0;

    const fetcher = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      requestedUrls.push(url);

      if (url.includes("/state/v1/slot")) {
        slotVersion += 1;
        return jsonOriginResponse({ slot: 380_000_000 + slotVersion });
      }
      if (url.includes("/state/v1/tx/pending-null")) {
        return jsonOriginResponse({ found: false, tx: null });
      }
      if (url.includes("/state/v1/tx/missing-404")) {
        return jsonOriginResponse({ ok: false, error: "transaction not found" }, { status: 404 });
      }
      if (url.includes("/state/v1/tx/confirmed-sig")) {
        return jsonOriginResponse({ found: true, slot: 350_000_001, err: null });
      }
      if (url.includes("/state/v1/block/999999999")) {
        return jsonOriginResponse(null);
      }
      if (url.includes("/state/v1/block/350000001")) {
        return jsonOriginResponse({ found: true, slot: 350_000_001, blockhash: "BlkHash111" });
      }
      return jsonOriginResponse({ ok: true, path: new URL(url).pathname });
    }) as typeof fetch;

    const { ctx, flush } = makeWaitUntilCtx();
    const handler = createEdgeHandler({ cache: new EdgeCache(), fetcher, now: () => nowMs });

    // 13a. All 6 hot /v1/* endpoints forward to https://node.bloodclient.app/state/v1/* and skip L2
    for (const ep of [
      "/v1/slot",
      "/v1/blockhash",
      "/v1/fees",
      "/v1/schedule",
      "/v1/live",
      "/v1/overview",
    ]) {
      const r1 = await handler.fetch(new Request(`https://rpc.bloodclient.app${ep}`), undefined, ctx);
      assert.equal(r1.status, 200);
      assert.equal(r1.headers.get("x-blood-edge-cache"), "MISS");

      const r2 = await handler.fetch(new Request(`https://rpc.bloodclient.app${ep}`), undefined, ctx);
      assert.equal(r2.status, 200);
      assert.equal(r2.headers.get("x-blood-edge-cache"), "HIT-L1");
    }
    await flush();

    assert.deepEqual(requestedUrls.slice(0, 6), [
      "https://node.bloodclient.app/state/v1/slot",
      "https://node.bloodclient.app/state/v1/blockhash",
      "https://node.bloodclient.app/state/v1/fees",
      "https://node.bloodclient.app/state/v1/schedule",
      "https://node.bloodclient.app/state/v1/live",
      "https://node.bloodclient.app/state/v1/overview",
    ]);
    assert.equal(l2MatchCalls, 0, "Hot /v1/* routes must skip L2");
    assert.equal(l2PutCalls, 0, "Hot /v1/* routes must not write L2");

    // 13b. SWR refresh on /v1/slot past 300 ms fresh window
    nowMs += 350;
    const staleSlot = await handler.fetch(new Request("https://rpc.bloodclient.app/v1/slot"), undefined, ctx);
    assert.equal(staleSlot.headers.get("x-blood-edge-cache"), "STALE-L1");
    assert.equal(((await staleSlot.json()) as { slot: number }).slot, 380_000_001);
    await flush();

    nowMs += 10;
    const freshSlot = await handler.fetch(new Request("https://rpc.bloodclient.app/v1/slot"), undefined, ctx);
    assert.equal(freshSlot.headers.get("x-blood-edge-cache"), "HIT-L1");
    assert.equal(((await freshSlot.json()) as { slot: number }).slot, 380_000_002);

    // 13c. Custom ORIGIN_URL base forwarding & query canonicalization
    const customEnv = { ORIGIN_URL: "https://ams-origin.example/state/rpc" };
    const q1 = await handler.fetch(
      new Request("https://rpc.bloodclient.app/v1/fees?b=2&a=1"),
      customEnv,
      ctx,
    );
    const q2 = await handler.fetch(
      new Request("https://rpc.bloodclient.app/v1/fees?a=1&b=2"),
      customEnv,
      ctx,
    );
    assert.equal(q1.headers.get("x-blood-edge-cache"), "MISS");
    assert.equal(q2.headers.get("x-blood-edge-cache"), "HIT-L1");
    assert.ok(requestedUrls.includes("https://ams-origin.example/state/v1/fees?b=2&a=1"));

    // 13d. Null / 404 /v1/tx/* and /v1/block/* are NEVER cached in L1 or L2
    const nullTx1 = await handler.fetch(
      new Request("https://rpc.bloodclient.app/v1/tx/pending-null"),
      undefined,
      ctx,
    );
    const nullTx2 = await handler.fetch(
      new Request("https://rpc.bloodclient.app/v1/tx/pending-null"),
      undefined,
      ctx,
    );
    assert.equal(nullTx1.headers.get("x-blood-edge-cache"), "MISS");
    assert.equal(nullTx2.headers.get("x-blood-edge-cache"), "MISS");

    const notFoundTx = await handler.fetch(
      new Request("https://rpc.bloodclient.app/v1/tx/missing-404"),
      undefined,
      ctx,
    );
    assert.equal(notFoundTx.status, 404);

    const nullBlk = await handler.fetch(
      new Request("https://rpc.bloodclient.app/v1/block/999999999"),
      undefined,
      ctx,
    );
    assert.equal(nullBlk.headers.get("x-blood-edge-cache"), "MISS");
    await flush();
    assert.equal(l2PutCalls, 0, "Null/404 /v1/tx and /v1/block must NEVER be stored in L2");

    // 13e. Non-null /v1/tx/:sig & /v1/block/:slot populate L2 and serve HIT-L2 on cold isolate
    const txOk = await handler.fetch(
      new Request("https://rpc.bloodclient.app/v1/tx/confirmed-sig"),
      undefined,
      ctx,
    );
    const blkOk = await handler.fetch(
      new Request("https://rpc.bloodclient.app/v1/block/350000001"),
      undefined,
      ctx,
    );
    await flush();
    assert.equal(txOk.status, 200);
    assert.equal(blkOk.status, 200);
    assert.equal(l2PutCalls, 2);

    const originCountBeforeCold = requestedUrls.length;
    const coldIsolate = createEdgeHandler({ cache: new EdgeCache(), fetcher, now: () => nowMs + 500 });
    const coldTx = await coldIsolate.fetch(
      new Request("https://rpc.bloodclient.app/v1/tx/confirmed-sig"),
    );
    const coldBlk = await coldIsolate.fetch(
      new Request("https://rpc.bloodclient.app/v1/block/350000001"),
    );
    assert.equal(coldTx.headers.get("x-blood-edge-cache"), "HIT-L2");
    assert.equal(coldBlk.headers.get("x-blood-edge-cache"), "HIT-L2");
    assert.equal(requestedUrls.length, originCountBeforeCold, "Cold isolate hits L2 with 0 origin calls");
    assert.equal(((await coldTx.json()) as { slot: number }).slot, 350_000_001);
    assert.equal(((await coldBlk.json()) as { blockhash: string }).blockhash, "BlkHash111");
  } finally {
    if (previousCaches === undefined) {
      delete globalRecord.caches;
    } else {
      globalRecord.caches = previousCaches;
    }
  }
});

// ---------------------------------------------------------------------------
// 14. HTTP/3 0-RTT Read-Only GET /rpc?m=...&p=...&id=...
// ---------------------------------------------------------------------------

test("14. GET /rpc?m=... enforces strict read-only allowlist (405 on writes) and shares L1 cache & singleflight with POST", async () => {
  let nowMs = 1_700_001_000_000;
  let originCalls = 0;
  let releaseGate: (() => void) | null = null;
  let markStarted: (() => void) | null = null;

  const handler = createEdgeHandler({
    cache: new EdgeCache(),
    now: () => nowMs,
    fetcher: (async (_input: string | URL | Request, init?: RequestInit) => {
      originCalls += 1;
      if (markStarted) {
        const cb = markStarted;
        markStarted = null;
        cb();
      }
      if (releaseGate) {
        await new Promise<void>((resolveWait) => {
          const prev = releaseGate;
          releaseGate = () => {
            prev?.();
            resolveWait();
          };
        });
      }
      const parsed = JSON.parse(String(init?.body ?? "{}")) as { id: unknown; method: string };
      if (parsed.method === "getBalance") {
        return jsonOriginResponse({
          jsonrpc: "2.0",
          id: parsed.id,
          result: { context: { slot: 381_000_000 }, value: 9_876_543_210 },
        });
      }
      return jsonOriginResponse({
        jsonrpc: "2.0",
        id: parsed.id,
        result: { value: { blockhash: "SharedSingleflightHash111111111111111111111" } },
      });
    }) as typeof fetch,
  });

  // 14a. Writes and non-allowlisted methods MUST return 405 with Allow: POST and 0 origin calls
  for (const blockedMethod of [
    "sendTransaction",
    "sendBundle",
    "sendJitoTransaction",
    "simulateTransaction",
    "simulateBundle",
    "requestAirdrop",
    "sendRawTransaction",
    "arbitraryUnknownMethod",
  ]) {
    const res = await handler.fetch(
      new Request(`https://rpc.bloodclient.app/rpc?m=${encodeURIComponent(blockedMethod)}&id=99`),
    );
    assert.equal(res.status, 405, `${blockedMethod} must return 405 over GET`);
    assert.equal(res.headers.get("allow"), "POST");
    assert.equal(res.headers.get("x-blood-edge-cache"), "BYPASS");
    const body = (await res.json()) as { id: number; error: { code: number } };
    assert.equal(body.id, 99);
    assert.equal(body.error.code, -32601);
  }
  assert.equal(originCalls, 0);

  // 14b. Malformed p JSON returns 400 with 0 origin calls
  const badParamsRes = await handler.fetch(
    new Request("https://rpc.bloodclient.app/rpc?m=getBalance&p=%7Bnot-json&id=bad"),
  );
  assert.equal(badParamsRes.status, 400);
  assert.equal(originCalls, 0);

  // 14c. POST warms L1 -> GET /rpc hits the EXACT SAME L1 entry with id rewriting
  const postWarm = await handler.fetch(
    makeRpcRequest({
      jsonrpc: "2.0",
      id: "post-1",
      method: "getBalance",
      params: ["11111111111111111111111111111111"],
    }),
  );
  assert.equal(postWarm.headers.get("x-blood-edge-cache"), "MISS");
  assert.equal(originCalls, 1);

  nowMs += 20;
  const pEncoded = encodeURIComponent(JSON.stringify(["11111111111111111111111111111111"]));
  const getHit = await handler.fetch(
    new Request(`https://rpc.bloodclient.app/rpc?m=getBalance&p=${pEncoded}&id=42`),
  );
  assert.equal(getHit.status, 200);
  assert.equal(getHit.headers.get("x-blood-edge-cache"), "HIT-L1");
  assert.equal(originCalls, 1, "GET /rpc must reuse POST L1 cache entry with 0 new origin calls");
  const getHitJson = (await getHit.json()) as { id: number; result: { value: number } };
  assert.equal(getHitJson.id, 42);
  assert.equal(getHitJson.result.value, 9_876_543_210);

  // 14d. Concurrent GET /rpc and POST coalesce on the exact same singleflight key
  let startedResolve!: () => void;
  const startedPromise = new Promise<void>((r) => {
    startedResolve = r;
  });
  markStarted = startedResolve;
  releaseGate = () => undefined;

  const getFlight = handler.fetch(
    new Request("https://rpc.bloodclient.app/rpc?m=getLatestBlockhash&p=%5B%5D&id=get-sf"),
  );
  const postFlight = handler.fetch(
    makeRpcRequest({ jsonrpc: "2.0", id: "post-sf", method: "getLatestBlockhash", params: [] }),
  );

  await startedPromise;
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(originCalls, 2, "Concurrent GET /rpc and POST must coalesce into 1 origin call");

  const unlock = releaseGate as (() => void) | null;
  releaseGate = null;
  unlock?.();

  const [sfGetRes, sfPostRes] = await Promise.all([getFlight, postFlight]);
  assert.equal(originCalls, 2);
  assert.equal(((await sfGetRes.json()) as { id: string }).id, "get-sf");
  assert.equal(((await sfPostRes.json()) as { id: string }).id, "post-sf");
});

// ---------------------------------------------------------------------------
// 15. Large Payload (>4 KiB / 264 KiB) Fast-Path JSON-RPC id Rewrite
// ---------------------------------------------------------------------------

test("15. Large 264 KiB getTokenAccountsByOwner payloads rewrite top-level id without full JSON.parse/JSON.stringify", async () => {
  // Construct realistic ~264 KiB token accounts array containing nested `"id"` keys inside parsed objects.
  const accounts = Array.from({ length: 1200 }, (_, i) => ({
    pubkey: `TokenAccount${String(i).padStart(32, "0")}`,
    account: {
      lamports: 2_039_280,
      owner: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
      data: {
        program: "spl-token",
        parsed: {
          info: {
            id: `nested-token-id-${i}`,
            mint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
            tokenAmount: { amount: String(i * 1_000_000), decimals: 6 },
          },
          type: "account",
        },
      },
    },
  }));
  const resultJson = JSON.stringify({ context: { slot: 382_000_000 }, value: accounts });
  assert.ok(resultJson.length > 260_000, `Expected >260 KB payload, got ${resultJson.length}`);
  assert.ok(resultJson.length > FAST_REWRITE_THRESHOLD_BYTES);

  // Test all 3 real-world key orderings: id second (JS/Node), id first (Rust BTreeMap), id last (Agave/Solana)
  const variants = [
    { name: "id-second", body: `{"jsonrpc":"2.0","id":1,"result":${resultJson}}` },
    { name: "id-first", body: `{"id":1,"jsonrpc":"2.0","result":${resultJson}}` },
    { name: "id-last", body: `{"jsonrpc":"2.0","result":${resultJson},"id":1}` },
  ];

  const origParse = JSON.parse;
  const origStringify = JSON.stringify;
  let parseCalls = 0;
  let largeStringifyCalls = 0;

  JSON.parse = ((...args: Parameters<typeof JSON.parse>) => {
    parseCalls += 1;
    return origParse(...args);
  }) as typeof JSON.parse;

  JSON.stringify = ((...args: Parameters<typeof JSON.stringify>) => {
    const out = origStringify(...args);
    if (typeof out === "string" && out.length > 1024) {
      largeStringifyCalls += 1;
    }
    return out;
  }) as typeof JSON.stringify;

  try {
    for (const v of variants) {
      // Identical id -> zero-allocation reference return
      const same = rewriteJsonRpcIds(v.body, 1, false);
      assert.equal(same, v.body, `${v.name}: identical id must return original string reference`);

      // Rewrite numeric -> string with quotes/backslash
      const strId = 'whale-"req"\\42';
      const rewrittenStr = rewriteJsonRpcIds(v.body, strId, false);
      assert.equal(parseCalls, 0, `${v.name}: fast rewrite must call JSON.parse 0 times`);
      assert.equal(largeStringifyCalls, 0, `${v.name}: fast rewrite must not stringify full payload`);

      const parsedStr = origParse(rewrittenStr) as {
        id: unknown;
        result: { value: Array<{ account: { data: { parsed: { info: { id: string } } } } }> };
      };
      assert.equal(parsedStr.id, strId);
      assert.equal(parsedStr.result.value[0].account.data.parsed.info.id, "nested-token-id-0");
      assert.equal(parsedStr.result.value[1199].account.data.parsed.info.id, "nested-token-id-1199");

      // Rewrite string -> null, then -> undefined (delete top-level id)
      const rewrittenNull = rewriteJsonRpcIds(rewrittenStr, null, false);
      assert.equal((origParse(rewrittenNull) as { id: unknown }).id, null);

      const rewrittenDeleted = rewriteJsonRpcIds(rewrittenNull, undefined, false);
      const parsedDeleted = origParse(rewrittenDeleted) as Record<string, unknown>;
      assert.equal(Object.prototype.hasOwnProperty.call(parsedDeleted, "id"), false);
      assert.equal(parseCalls, 0, `${v.name}: all fast-path rewrites must avoid JSON.parse`);
    }

    // End-to-end HIT-L1 on a 264 KiB getTokenAccountsByOwner payload: 0 full-body parse/stringify
    const whaleBody = variants[2].body;
    const handler = createEdgeHandler({
      cache: new EdgeCache(),
      now: () => 1_700_001_100_000,
      fetcher: (async () =>
        new Response(whaleBody, {
          status: 200,
          headers: { "content-type": "application/json" },
        })) as typeof fetch,
    });

    const reqPayload = {
      jsonrpc: "2.0",
      id: 1,
      method: "getTokenAccountsByOwner",
      params: ["WhaleOwner111111111111111111111111111111111"],
    };
    const missRes = await handler.fetch(makeRpcRequest(reqPayload));
    assert.equal(missRes.headers.get("x-blood-edge-cache"), "MISS");
    assert.equal(largeStringifyCalls, 0, "MISS must never full-stringify 264 KiB payload");

    // Reset parse counter before HIT-L1 (only the small request body is parsed by classifyRpcRequest)
    parseCalls = 0;
    largeStringifyCalls = 0;
    const hitRes = await handler.fetch(
      makeRpcRequest({ ...reqPayload, id: "whale-hit-77" }),
    );
    assert.equal(hitRes.headers.get("x-blood-edge-cache"), "HIT-L1");
    assert.equal(parseCalls, 1, "HIT-L1 must parse ONLY the tiny request body, never the 264 KiB response");
    assert.equal(largeStringifyCalls, 0, "HIT-L1 must never stringify the 264 KiB response");
    const hitBody = await hitRes.text();
    assert.equal((origParse(hitBody) as { id: string }).id, "whale-hit-77");

    // Unusual shape: large object with NO top-level id injects id raw with 0 JSON.parse calls
    const noIdBody = `{"jsonrpc":"2.0","result":${resultJson}}`;
    parseCalls = 0;
    largeStringifyCalls = 0;
    const addedId = rewriteJsonRpcIds(noIdBody, "injected-id", false);
    assert.equal(parseCalls, 0, "Missing top-level id must inject id raw without calling JSON.parse");
    assert.equal(largeStringifyCalls, 0, "Missing top-level id must not stringify full payload");
    assert.equal((origParse(addedId) as { id: string }).id, "injected-id");
  } finally {
    JSON.parse = origParse;
    JSON.stringify = origStringify;
  }
});

// ---------------------------------------------------------------------------
// 16. Big-Integer (>53-bit u64) Precision Preservation (Single + Batch + E2E)
// ---------------------------------------------------------------------------

test("16. rewriteJsonRpcIds preserves >53-bit u64 integers verbatim across small single responses, batches, and edge L1 hits", async () => {
  const BIG_ODD = "9007199254740993"; // 2^53 + 1 (JS Number rounds to 9007199254740992)
  const U64_MAX = "18446744073709551615"; // u64::MAX (JS Number rounds to 18446744073709552000)

  const origParse = JSON.parse;
  const origStringify = JSON.stringify;
  let parseCalls = 0;

  JSON.parse = ((...args: Parameters<typeof JSON.parse>) => {
    parseCalls += 1;
    return origParse(...args);
  }) as typeof JSON.parse;

  try {
    // 16a. Small single response (<4096 B) containing >53-bit integers AND nested `"id"` inside `result`
    const smallSingle = `{"jsonrpc":"2.0","id":1,"result":{"id":"nested-keep-1","lamports":${BIG_ODD},"maxU64":${U64_MAX},"deep":[{"id":42,"reserve":${U64_MAX}}]}}`;
    assert.ok(smallSingle.length < FAST_REWRITE_THRESHOLD_BYTES);

    const numRewritten = rewriteJsonRpcIds(smallSingle, 99, false);
    assert.equal(parseCalls, 0, "Small single rewrite must never call JSON.parse");
    assert.equal(
      numRewritten,
      `{"jsonrpc":"2.0","id":99,"result":{"id":"nested-keep-1","lamports":${BIG_ODD},"maxU64":${U64_MAX},"deep":[{"id":42,"reserve":${U64_MAX}}]}}`,
    );

    // String id -> different string id
    const strSingle = `{"jsonrpc":"2.0","result":{"id":"nested-str","amount":${BIG_ODD},"cap":${U64_MAX}},"id":"abc"}`;
    const strRewritten = rewriteJsonRpcIds(strSingle, "xyz", false);
    assert.equal(parseCalls, 0);
    assert.equal(
      strRewritten,
      `{"jsonrpc":"2.0","result":{"id":"nested-str","amount":${BIG_ODD},"cap":${U64_MAX}},"id":"xyz"}`,
    );

    // Numeric id -> null
    const nullRewritten = rewriteJsonRpcIds(smallSingle, null, false);
    assert.equal(parseCalls, 0);
    assert.equal(
      nullRewritten,
      `{"jsonrpc":"2.0","id":null,"result":{"id":"nested-keep-1","lamports":${BIG_ODD},"maxU64":${U64_MAX},"deep":[{"id":42,"reserve":${U64_MAX}}]}}`,
    );

    // Delete top-level id (`undefined`) while keeping nested `"id"` and big integers byte-for-byte
    const deletedRewritten = rewriteJsonRpcIds(smallSingle, undefined, false);
    assert.equal(parseCalls, 0);
    assert.equal(
      deletedRewritten,
      `{"jsonrpc":"2.0","result":{"id":"nested-keep-1","lamports":${BIG_ODD},"maxU64":${U64_MAX},"deep":[{"id":42,"reserve":${U64_MAX}}]}}`,
    );

    // Inject top-level id when absent while keeping nested `"id"` and big integers byte-for-byte
    const injectedRewritten = rewriteJsonRpcIds(deletedRewritten, "fresh-id", false);
    assert.equal(parseCalls, 0);
    assert.equal(
      injectedRewritten,
      `{"jsonrpc":"2.0","result":{"id":"nested-keep-1","lamports":${BIG_ODD},"maxU64":${U64_MAX},"deep":[{"id":42,"reserve":${U64_MAX}}]},"id":"fresh-id"}`,
    );

    // Escaped top-level key `\u0069d` rewritten without touching nested `"id"` or big integers
    const escapedKeySingle = `{"jsonrpc":"2.0","\\u0069d":1,"result":{"id":"nested","v":${U64_MAX}}}`;
    const escapedRewritten = rewriteJsonRpcIds(escapedKeySingle, 77, false);
    assert.equal(parseCalls, 0);
    assert.ok(escapedRewritten.includes(`"v":${U64_MAX}`));
    assert.ok(escapedRewritten.includes(`"id":"nested"`));
    assert.equal((origParse(escapedRewritten) as { id: number }).id, 77);

    // 16b. Batch response `[obj1, obj2]` preserving `u64::MAX` & `9007199254740993` verbatim
    const batchRaw = `[ {"jsonrpc":"2.0","id":1,"result":{"id":"inner-1","lamports":${BIG_ODD},"nested":{"id":10,"max":${U64_MAX}}}}, {"jsonrpc":"2.0","result":{"id":"inner-2","reserves":[${BIG_ODD},${U64_MAX}]},"id":"abc"} ]`;
    parseCalls = 0;
    const batchRewritten = rewriteJsonRpcIds(batchRaw, [99, "xyz"], true);
    assert.equal(parseCalls, 0, "Batch rewrite must never call JSON.parse");
    assert.equal(
      batchRewritten,
      `[ {"jsonrpc":"2.0","id":99,"result":{"id":"inner-1","lamports":${BIG_ODD},"nested":{"id":10,"max":${U64_MAX}}}}, {"jsonrpc":"2.0","result":{"id":"inner-2","reserves":[${BIG_ODD},${U64_MAX}]},"id":"xyz"} ]`,
    );

    // Batch with null + deleted id + missing id injection
    const batchMixedRaw = `[{"jsonrpc":"2.0","id":1,"result":${U64_MAX}},{"jsonrpc":"2.0","id":"drop","result":${BIG_ODD}},{"jsonrpc":"2.0","result":{"v":${U64_MAX}}}]`;
    const batchMixedRewritten = rewriteJsonRpcIds(batchMixedRaw, [null, undefined, 555], true);
    assert.equal(parseCalls, 0);
    assert.equal(
      batchMixedRewritten,
      `[{"jsonrpc":"2.0","id":null,"result":${U64_MAX}},{"jsonrpc":"2.0","result":${BIG_ODD}},{"jsonrpc":"2.0","result":{"v":${U64_MAX}},"id":555}]`,
    );
  } finally {
    JSON.parse = origParse;
    JSON.stringify = origStringify;
  }

  // 16c. End-to-end Edge Worker MISS + HIT-L1 single & batch responses preserve exact u64 digits
  let nowMs = 1_700_002_000_000;
  const handler = createEdgeHandler({
    cache: new EdgeCache(),
    now: () => nowMs,
    fetcher: (async (_input: string | URL | Request, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body ?? "{}")) as unknown;
      if (Array.isArray(parsed)) {
        return new Response(
          `[{"jsonrpc":"2.0","id":1,"result":{"context":{"slot":390000000},"value":${BIG_ODD}}},{"jsonrpc":"2.0","id":2,"result":{"context":{"slot":390000000},"value":${U64_MAX}}}]`,
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        `{"jsonrpc":"2.0","id":1,"result":{"context":{"slot":390000000},"value":${U64_MAX},"exactOdd":${BIG_ODD},"id":"nested-account-id"}}`,
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch,
  });

  // Single MISS + HIT-L1
  const singleMiss = await handler.fetch(
    makeRpcRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "getBalance",
      params: ["11111111111111111111111111111111"],
    }),
  );
  assert.equal(singleMiss.headers.get("x-blood-edge-cache"), "MISS");
  const singleMissText = await singleMiss.text();
  assert.ok(singleMissText.includes(`"value":${U64_MAX}`));
  assert.ok(singleMissText.includes(`"exactOdd":${BIG_ODD}`));

  nowMs += 20;
  const singleHit = await handler.fetch(
    makeRpcRequest({
      jsonrpc: "2.0",
      id: "amm-verify-99",
      method: "getBalance",
      params: ["11111111111111111111111111111111"],
    }),
  );
  assert.equal(singleHit.headers.get("x-blood-edge-cache"), "HIT-L1");
  const singleHitText = await singleHit.text();
  assert.equal(
    singleHitText,
    `{"jsonrpc":"2.0","id":"amm-verify-99","result":{"context":{"slot":390000000},"value":${U64_MAX},"exactOdd":${BIG_ODD},"id":"nested-account-id"}}`,
  );

  // Batch MISS + HIT-L1
  const batchMiss = await handler.fetch(
    makeRpcRequest([
      { jsonrpc: "2.0", id: 1, method: "getBalance", params: ["11111111111111111111111111111111"] },
      { jsonrpc: "2.0", id: 2, method: "getBalance", params: ["TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"] },
    ]),
  );
  assert.equal(batchMiss.headers.get("x-blood-edge-cache"), "MISS");
  const batchMissText = await batchMiss.text();
  assert.ok(batchMissText.includes(`"value":${BIG_ODD}`));
  assert.ok(batchMissText.includes(`"value":${U64_MAX}`));

  nowMs += 20;
  const batchHit = await handler.fetch(
    makeRpcRequest([
      { jsonrpc: "2.0", id: 99, method: "getBalance", params: ["11111111111111111111111111111111"] },
      { jsonrpc: "2.0", id: "xyz", method: "getBalance", params: ["TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"] },
    ]),
  );
  assert.equal(batchHit.headers.get("x-blood-edge-cache"), "HIT-L1");
  const batchHitText = await batchHit.text();
  assert.equal(
    batchHitText,
    `[{"jsonrpc":"2.0","id":99,"result":{"context":{"slot":390000000},"value":${BIG_ODD}}},{"jsonrpc":"2.0","id":"xyz","result":{"context":{"slot":390000000},"value":${U64_MAX}}}]`,
  );
});

test("12. Edge worker files and deploy script contain zero hardcoded IPv4 addresses or secrets", () => {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      if (entry === "node_modules" || entry === ".wrangler" || entry === "dist") continue;
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) {
        walk(full);
      } else {
        files.push(full);
      }
    }
  };
  walk(EDGE_ROOT);

  const deployScript = join(REPO_ROOT, "scripts", "deploy-edge.mjs");
  if (existsSync(deployScript)) {
    files.push(deployScript);
  }

  const ipv4Re = /\b(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\b/g;
  const secretRe = /\b(?:cfut|cfat|ghp|sk_live)_[A-Za-z0-9_-]{12,}\b|\bBearer\s+[A-Za-z0-9._-]{20,}\b/;

  for (const file of files) {
    const src = readFileSync(file, "utf8");
    const rel = relative(REPO_ROOT, file).replace(/\\/g, "/");
    for (const m of src.matchAll(ipv4Re)) {
      const octets = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
      if (octets.every((n) => n >= 0 && n <= 255)) {
        assert.fail(`Hardcoded IPv4 literal found in ${rel}: ${m[0]}`);
      }
    }
    assert.doesNotMatch(src, secretRe, `Potential hardcoded secret found in ${rel}`);
  }
});
