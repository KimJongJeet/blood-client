import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import * as nodeModule from "node:module";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  BLOOD_DIRECT_RPC_URL,
  BLOOD_SOCKET_WS_URL,
  bloodSocket,
  BloodSocketClient,
  type BloodStateSnapshot,
  getBloodStateSnapshot,
  parseBloodStatePayload,
  subscribeBloodState,
} from "../src/lib/blood-socket.ts";
import {
  BLOCKHASH_CACHE_MAX_AGE_MS,
  getCachedBlockhash,
  resolveFastBlockhash,
} from "../src/lib/carry.ts";
import { atNode } from "../src/lib/door.ts";
import {
  getActivePriorityFeeMicroLamports,
  ingestBloodSocketPriorityFees,
  isPriorityFeeWsFresh,
} from "../src/lib/priority-fee.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = resolve(__dirname, "..");

const HASH_A = "EkSnNWid2cvwEVnVx9aBqawnmiCNiDgp3gUdkDPTKN1N";
const HASH_B = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
const HASH_C = "7Np41oeYqPefeNQEHSv1UDhYrehxin3NStELsSKCT4K2";
const BLOOD_MINT = "SNKYX2Lf3g146FMDXri48Cqi9cWi3SStbno74Ndpump";
const POOL_ADDR = "8uKzq9nHjHtuvGxMTRybhtrx9pqs4nXxpFyLhwDhduuK";

class MockWebSocket {
  static instances: MockWebSocket[] = [];
  readonly url: string;
  readonly sent: string[] = [];
  readyState = 0; // CONNECTING
  closed = false;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;

  constructor(url: string) {
    this.url = url;
    MockWebSocket.instances.push(this);
  }

  emitOpen(): void {
    this.readyState = 1; // OPEN
    this.onopen?.();
  }

  emitMessage(payload: unknown): void {
    const data = typeof payload === "string" ? payload : JSON.stringify(payload);
    this.onmessage?.({ data });
  }

  emitError(): void {
    this.onerror?.();
  }

  emitClose(): void {
    this.readyState = 3; // CLOSED
    this.closed = true;
    this.onclose?.();
  }

  send(data: string): void {
    if (this.readyState !== 1) throw new Error("WebSocket is not open");
    this.sent.push(data);
  }

  close(): void {
    this.readyState = 3;
    this.closed = true;
  }
}

type ResolveHook = (
  specifier: string,
  context: { parentURL?: string },
  nextResolve: (specifier: string, context: { parentURL?: string }) => unknown,
) => unknown;

let hooksRegistered = false;

function ensureRouteResolveHooks(): void {
  if (hooksRegistered) return;
  hooksRegistered = true;
  const registerHooks = (
    nodeModule as typeof nodeModule & {
      registerHooks?: (hooks: { resolve?: ResolveHook }) => void;
    }
  ).registerHooks;

  registerHooks?.({
    resolve(specifier, context, nextResolve) {
      if (specifier === "server-only") {
        return { shortCircuit: true, url: "data:text/javascript,export {};" };
      }
      if (specifier.startsWith("@/")) {
        const rel = specifier.slice(2);
        for (const candidate of [
          resolve(WEB_ROOT, "src", `${rel}.ts`),
          resolve(WEB_ROOT, "src", `${rel}.tsx`),
          resolve(WEB_ROOT, "src", rel),
        ]) {
          if (existsSync(candidate)) {
            return { shortCircuit: true, url: pathToFileURL(candidate).href };
          }
        }
      }
      if (
        (specifier.startsWith("./") || specifier.startsWith("../")) &&
        context.parentURL?.startsWith("file:") &&
        !/\.[a-z]+$/i.test(specifier)
      ) {
        const parentDir = dirname(fileURLToPath(context.parentURL));
        const tsCandidate = resolve(parentDir, `${specifier}.ts`);
        if (existsSync(tsCandidate)) {
          return { shortCircuit: true, url: pathToFileURL(tsCandidate).href };
        }
      }
      return nextResolve(specifier, context);
    },
  });
}

// ---------------------------------------------------------------------------
// 1. BloodSocket SSR Safety & Reference-Counted Singleton Lifecycle
// ---------------------------------------------------------------------------

test("BloodSocket is strictly SSR-safe when window is undefined and opens lazily on first browser subscriber", () => {
  const originalWindow = (globalThis as { window?: unknown }).window;
  const originalWebSocket = globalThis.WebSocket;
  MockWebSocket.instances = [];

  try {
    delete (globalThis as { window?: unknown }).window;
    (globalThis as { WebSocket: unknown }).WebSocket = MockWebSocket;
    bloodSocket.reset();

    assert.equal(BLOOD_SOCKET_WS_URL, process.env.NEXT_PUBLIC_WS_URL?.trim() || "wss://rpc.bloodclient.app/ws");
    assert.equal(BLOOD_DIRECT_RPC_URL, process.env.NEXT_PUBLIC_RPC_URL?.trim() || "https://rpc.bloodclient.app");
    assert.equal(getBloodStateSnapshot().blockhash, null);
    assert.equal(bloodSocket.isOpen(), false);

    // Subscribing in SSR must never open a WebSocket or throw.
    const unsubSsr = subscribeBloodState(() => {});
    assert.equal(MockWebSocket.instances.length, 0);
    unsubSsr();
    assert.equal(bloodSocket.getRefCount(), 0);

    // Browser environment: refCount 0 -> 1 opens exactly one socket; 1 -> 2 shares it; 1 -> 0 closes cleanly.
    (globalThis as { window?: unknown }).window = { location: { hostname: "bloodclient.app" } };
    const unsubA = subscribeBloodState(() => {});
    assert.equal(MockWebSocket.instances.length, 1);
    assert.equal(MockWebSocket.instances[0].url, atNode(BLOOD_SOCKET_WS_URL));
    assert.equal(bloodSocket.getRefCount(), 1);

    const unsubB = subscribeBloodState(() => {});
    assert.equal(MockWebSocket.instances.length, 1, "second subscriber must reuse the singleton WebSocket");
    assert.equal(bloodSocket.getRefCount(), 2);

    // Double-unsubscribing A is idempotent and keeps socket open for B.
    unsubA();
    unsubA();
    assert.equal(bloodSocket.getRefCount(), 1);
    assert.equal(MockWebSocket.instances[0].closed, false);

    // Final unsubscribe tears down the socket cleanly.
    unsubB();
    assert.equal(bloodSocket.getRefCount(), 0);
    assert.equal(MockWebSocket.instances[0].closed, true);
  } finally {
    bloodSocket.reset();
    (globalThis as { WebSocket: unknown }).WebSocket = originalWebSocket;
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = originalWindow;
    }
  }
});

// ---------------------------------------------------------------------------
// 2. BloodSocket `bloodStateSubscribe` Parsing, Partial Merges & `-32601` Handling
// ---------------------------------------------------------------------------

test("BloodSocket parses bloodStateNotification snapshots, preserves partial fields, guards monotonic slots, and ignores -32601 cleanly", () => {
  let fakeNow = 1_800_000_000_000;
  const sockets: MockWebSocket[] = [];
  const client = new BloodSocketClient({
    wsUrl: "wss://rpc.bloodclient.app/ws",
    now: () => fakeNow,
    webSocketFactory: (url) => {
      const ws = new MockWebSocket(url);
      sockets.push(ws);
      return ws as unknown as WebSocket;
    },
  });

  const received: BloodStateSnapshot[] = [];
  const unsub = client.subscribeState((snap) => received.push(snap));

  assert.equal(sockets.length, 1);
  const ws = sockets[0];
  ws.emitOpen();

  // Sends `bloodStateSubscribe` immediately upon open.
  assert.equal(ws.sent.length, 1);
  const subReq = JSON.parse(ws.sent[0]) as { jsonrpc: string; id: number; method: string };
  assert.deepEqual(subReq, { jsonrpc: "2.0", id: 1, method: "bloodStateSubscribe" });

  // Server acks subscription ID 42.
  ws.emitMessage({ jsonrpc: "2.0", id: 1, result: 42 });
  assert.equal(client.isBloodStateUnsupported(), false);

  // Full state notification pushes slot, parent, blockhash, lastValidBlockHeight, fees, and live into RAM.
  ws.emitMessage({
    jsonrpc: "2.0",
    method: "bloodStateNotification",
    params: {
      subscription: 42,
      result: {
        slot: 490_000_100,
        parent: 490_000_099,
        blockhash: HASH_A,
        lastValidBlockHeight: 490_000_250,
        fees: {
          slot: 490_000_100,
          source: "blood-svm",
          tiers: {
            economy: 1_000,
            standard: 12_000,
            fast: 45_000,
            turbo: 180_000,
            ultra: 900_000,
          },
        },
        live: {
          slot: 490_000_100,
          nodes: 1_450,
          passed: 9_800,
          missed: 12,
          rtt: 14,
        },
      },
    },
  });

  assert.equal(received.length, 1);
  const snap1 = client.getSnapshot();
  assert.equal(snap1.slot, 490_000_100);
  assert.equal(snap1.parent, 490_000_099);
  assert.equal(snap1.blockhash, HASH_A);
  assert.equal(snap1.lastValidBlockHeight, 490_000_250);
  assert.equal(snap1.updatedAt, fakeNow);
  assert.equal(snap1.blockhashUpdatedAt, fakeNow);
  assert.equal(snap1.feesUpdatedAt, fakeNow);
  assert.equal(snap1.liveUpdatedAt, fakeNow);
  assert.equal((snap1.live as { nodes?: number }).nodes, 1_450);

  // Fees-only update 5s later must NOT falsely refresh `blockhashUpdatedAt`.
  fakeNow += 5_000;
  ws.emitMessage({
    jsonrpc: "2.0",
    method: "bloodStateNotification",
    params: {
      subscription: 42,
      result: {
        slot: 490_000_101,
        fees: { standard: 15_000, fast: 60_000, turbo: 220_000, ultra: 1_100_000 },
      },
    },
  });
  const snap2 = client.getSnapshot();
  assert.equal(snap2.slot, 490_000_101);
  assert.equal(snap2.blockhash, HASH_A);
  assert.equal(snap2.blockhashUpdatedAt, fakeNow - 5_000);
  assert.equal(snap2.feesUpdatedAt, fakeNow);

  // Older out-of-order slot must NOT regress slot or blockhash.
  fakeNow += 1_000;
  ws.emitMessage({
    jsonrpc: "2.0",
    method: "bloodStateNotification",
    params: {
      subscription: 42,
      result: {
        slot: 490_000_050,
        blockhash: HASH_B,
      },
    },
  });
  assert.equal(client.getSnapshot().slot, 490_000_101);
  assert.equal(client.getSnapshot().blockhash, HASH_A);

  // Snake-case & context/value payloads are normalized cleanly.
  const snake = parseBloodStatePayload({
    context: { slot: 490_000_110 },
    value: {
      parent_slot: 490_000_109,
      blockhash: HASH_B,
      last_valid_block_height: 490_000_260,
    },
  });
  assert.ok(snake);
  assert.equal(snake.slot, 490_000_110);
  assert.equal(snake.parent, 490_000_109);
  assert.equal(snake.blockhash, HASH_B);
  assert.equal(snake.lastValidBlockHeight, 490_000_260);

  unsub();

  // Peer returning -32601 to `bloodStateSubscribe` is ignored silently while socket stays open.
  const legacyClient = new BloodSocketClient({
    wsUrl: "wss://rpc.bloodclient.app/ws",
    now: () => fakeNow,
    webSocketFactory: (url) => {
      const s = new MockWebSocket(url);
      sockets.push(s);
      return s as unknown as WebSocket;
    },
  });
  const unsubLegacy = legacyClient.subscribeState(() => {});
  const legacyWs = sockets[1];
  legacyWs.emitOpen();
  legacyWs.emitMessage({
    jsonrpc: "2.0",
    id: 1,
    error: { code: -32601, message: "Method not found: bloodStateSubscribe" },
  });
  assert.equal(legacyClient.isBloodStateUnsupported(), true);
  assert.equal(legacyClient.isOpen(), true);
  assert.equal(legacyWs.closed, false);

  // Bonus: standard blockNotification on the shared socket still refreshes RAM blockhash.
  legacyWs.emitMessage({
    jsonrpc: "2.0",
    method: "blockNotification",
    params: {
      subscription: 9,
      result: {
        context: { slot: 490_000_200 },
        value: {
          slot: 490_000_200,
          block: { blockhash: HASH_C, parentSlot: 490_000_199, blockHeight: 490_000_200 },
        },
      },
    },
  });
  assert.equal(legacyClient.getSnapshot().blockhash, HASH_C);
  assert.equal(legacyClient.getSnapshot().slot, 490_000_200);

  unsubLegacy();
});

// ---------------------------------------------------------------------------
// 3. BloodSocket Multiplexed Unary `callRpcOverWs` Correlation & Fallbacks
// ---------------------------------------------------------------------------

test("BloodSocket callRpcOverWs correlates concurrent numeric IDs over WS and falls back to POST text/plain on closed, -32601, or timeout", async () => {
  const sockets: MockWebSocket[] = [];
  const httpCalls: { url: string; contentType: string | null; method: string }[] = [];

  const mockFetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const headers = new Headers(init?.headers);
    const parsed = JSON.parse(String(init?.body ?? "{}")) as { id: number; method: string };
    httpCalls.push({ url, contentType: headers.get("content-type"), method: parsed.method });

    return new Response(
      JSON.stringify({
        jsonrpc: "2.0",
        id: parsed.id,
        result: parsed.method === "getSlot" ? 490_000_999 : { via: "http-fallback" },
      }),
      {
        status: 200,
        headers: {
          "content-type": "application/json",
          "x-blood-source": "blood-state",
          "x-blood-rpc-calls": "0",
          "x-blood-latency-ms": "0.04",
        },
      },
    );
  }) as typeof fetch;

  const client = new BloodSocketClient({
    wsUrl: "wss://rpc.bloodclient.app/ws",
    rpcUrl: "https://rpc.bloodclient.app",
    fallbackRpcUrl: "/api/rpc",
    fetcher: mockFetcher,
    webSocketFactory: (url) => {
      const ws = new MockWebSocket(url);
      sockets.push(ws);
      return ws as unknown as WebSocket;
    },
  });

  // Case A: Socket not open -> immediate zero-preflight `POST text/plain` fallback.
  const coldRes = await client.callRpc<number>("getSlot", [{ commitment: "confirmed" }]);
  assert.equal(coldRes.transport, "http");
  assert.equal(coldRes.result, 490_000_999);
  assert.equal(coldRes.source, "blood-state");
  assert.equal(coldRes.rpcCalls, "0");
  assert.equal(httpCalls.length, 1);
  assert.equal(httpCalls[0].url, "https://node.bloodclient.app/state/rpc");
  assert.equal(httpCalls[0].contentType, "text/plain");

  // Open socket and attach subscriber.
  const unsub = client.subscribeState(() => {});
  const ws = sockets[0];
  ws.emitOpen();

  // Case B: Out-of-order concurrent WS calls correlate cleanly by numeric ID with zero HTTP calls.
  const pSlot = client.callRpc<number>("getSlot", [{ commitment: "confirmed" }], 2_000);
  const pHash = client.callRpc<{ value: { blockhash: string } }>("getLatestBlockhash", [], 2_000);
  const pInvalid = client.callRpc("getBalance", ["bad-key"], 2_000);

  // ws.sent[0] is bloodStateSubscribe; [1..3] are the 3 unary RPC calls.
  const reqSlot = JSON.parse(ws.sent[1]) as { id: number; method: string };
  const reqHash = JSON.parse(ws.sent[2]) as { id: number; method: string };
  const reqInvalid = JSON.parse(ws.sent[3]) as { id: number; method: string };
  assert.equal(reqSlot.method, "getSlot");
  assert.equal(reqHash.method, "getLatestBlockhash");
  assert.equal(reqInvalid.method, "getBalance");

  // Respond out-of-order (Hash first, then Invalid -32602 error, then Slot).
  ws.emitMessage({ jsonrpc: "2.0", id: reqHash.id, result: { value: { blockhash: HASH_A } } });
  ws.emitMessage({
    jsonrpc: "2.0",
    id: reqInvalid.id,
    error: { code: -32602, message: "Invalid pubkey" },
  });
  ws.emitMessage({ jsonrpc: "2.0", id: reqSlot.id, result: 490_000_555 });

  const [rSlot, rHash, rInvalid] = await Promise.all([pSlot, pHash, pInvalid]);
  assert.equal(rSlot.transport, "ws");
  assert.equal(rSlot.result, 490_000_555);
  assert.equal(rHash.transport, "ws");
  assert.equal(rHash.result?.value.blockhash, HASH_A);
  assert.equal(rInvalid.transport, "ws");
  assert.equal(rInvalid.error?.code, -32602);
  assert.equal(httpCalls.length, 1, "WS hits and non--32601 errors must not hit HTTP");

  // Case C: WS returns -32601 (server hasn't enabled unary WS RPC) -> transparent POST text/plain fallback.
  const pFallbackMethod = client.callRpc("getHealth", [], 2_000);
  const reqHealth = JSON.parse(ws.sent[4]) as { id: number; method: string };
  ws.emitMessage({
    jsonrpc: "2.0",
    id: reqHealth.id,
    error: { code: -32601, message: "Method not found: getHealth" },
  });
  const rHealth = await pFallbackMethod;
  assert.equal(rHealth.transport, "http");
  assert.deepEqual(rHealth.result, { via: "http-fallback" });
  assert.equal(httpCalls.length, 2);
  assert.equal(httpCalls[1].contentType, "text/plain");

  // Case D: WS timeout -> cleans up pending entry and falls back to POST text/plain.
  const rTimeout = await client.callRpc("getVersion", [], 60);
  assert.equal(rTimeout.transport, "http");
  assert.deepEqual(rTimeout.result, { via: "http-fallback" });
  assert.equal(httpCalls.length, 3);
  assert.equal(httpCalls[2].method, "getVersion");
  assert.equal(httpCalls[2].contentType, "text/plain");

  unsub();
  client.reset();
});

test("BloodSocket reconnects with exponential backoff when closed with active subscribers and stops when released", async () => {
  const sockets: MockWebSocket[] = [];
  const client = new BloodSocketClient({
    wsUrl: "wss://rpc.bloodclient.app/ws",
    initialBackoffMs: 25,
    maxBackoffMs: 100,
    webSocketFactory: (url) => {
      const ws = new MockWebSocket(url);
      sockets.push(ws);
      return ws as unknown as WebSocket;
    },
  });

  const unsub = client.subscribeState(() => {});
  assert.equal(sockets.length, 1);
  sockets[0].emitOpen();
  sockets[0].emitClose();

  // Wait past initial 25ms backoff for reconnect attempt.
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(sockets.length, 2);
  sockets[1].emitOpen();
  assert.equal(sockets[1].sent.length, 1);
  assert.equal(JSON.parse(sockets[1].sent[0]).method, "bloodStateSubscribe");

  unsub();
  assert.equal(sockets[1].closed, true);
  client.reset();
});

// ---------------------------------------------------------------------------
// 4. `carry.ts` 0.00 ms Cached Blockhash Fast-Path & Fallback Chain
// ---------------------------------------------------------------------------

test("carry.ts resolveFastBlockhash returns 0.00 ms RAM BloodSocket blockhash when <12s old, then falls back direct /v1/blockhash -> /api/blockhash", async () => {
  assert.equal(BLOCKHASH_CACHE_MAX_AGE_MS, 12_000);

  try {
    bloodSocket.reset();

    // 1. Fresh in-RAM BloodSocket blockhash (< 12s old) -> 0 network fetches!
    bloodSocket.applyStateDelta({ slot: 490_100_000, blockhash: HASH_A, lastValidBlockHeight: 490_100_150 });
    const snapTime = bloodSocket.getSnapshot().blockhashUpdatedAt!;

    let fetchCount = 0;
    const neverCalledFetch = (async () => {
      fetchCount += 1;
      throw new Error("Should not fetch when BloodSocket RAM blockhash is fresh");
    }) as typeof fetch;

    assert.equal(getCachedBlockhash(snapTime + 2_000), HASH_A);
    const fast = await resolveFastBlockhash({ now: snapTime + 2_000, fetcher: neverCalledFetch });
    assert.deepEqual(fast, { blockhash: HASH_A, source: "blood-socket" });
    assert.equal(fetchCount, 0);

    // 2. Stale RAM blockhash (>= 12s old) -> hits direct GET /v1/blockhash at the node (zero custom preflight headers).
    assert.equal(getCachedBlockhash(snapTime + 12_000), null);
    const directCalls: { url: string; headers: Headers }[] = [];
    const directFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      directCalls.push({ url, headers: new Headers(init?.headers) });
      return new Response(JSON.stringify({ blockhash: HASH_B, slot: 490_100_030 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    const fromEdge = await resolveFastBlockhash({ now: snapTime + 12_500, fetcher: directFetch });
    assert.deepEqual(fromEdge, { blockhash: HASH_B, source: "direct-edge" });
    assert.equal(directCalls.length, 1);
    assert.equal(directCalls[0].url, atNode(`${BLOOD_DIRECT_RPC_URL.replace(/\/+$/, "")}/v1/blockhash`));
    assert.equal(directCalls[0].headers.get("content-type"), null, "GET /v1/blockhash must stay CORS-safelisted with zero preflight headers");

    // 3. Direct /v1/blockhash fails (404 / network error) -> graceful fallback to /api/blockhash.
    const fallbackUrls: string[] = [];
    const fallbackFetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      fallbackUrls.push(url);
      if (url.endsWith("/v1/blockhash")) {
        return new Response("Not Found", { status: 404 });
      }
      if (url === "/api/blockhash") {
        return new Response(JSON.stringify({ blockhash: HASH_C }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as typeof fetch;

    const fromApi = await resolveFastBlockhash({ now: snapTime + 15_000, fetcher: fallbackFetch });
    assert.deepEqual(fromApi, { blockhash: HASH_C, source: "api-fallback" });
    assert.deepEqual(fallbackUrls, [
      atNode(`${BLOOD_DIRECT_RPC_URL.replace(/\/+$/, "")}/v1/blockhash`),
      "/api/blockhash",
    ]);
  } finally {
    bloodSocket.reset();
  }
});

// ---------------------------------------------------------------------------
// 5. `priority-fee.ts` Unified BloodSocket Fee Consumption
// ---------------------------------------------------------------------------

test("priority-fee.ts ingests pushed BloodSocket fees into active oracle and reports freshness only while WS is open", () => {
  const originalWindow = (globalThis as { window?: unknown }).window;
  const originalWebSocket = globalThis.WebSocket;
  MockWebSocket.instances = [];

  try {
    (globalThis as { window?: unknown }).window = { location: { hostname: "bloodclient.app" } };
    (globalThis as { WebSocket: unknown }).WebSocket = MockWebSocket;
    bloodSocket.reset();

    const now = Date.now();
    const snap: BloodStateSnapshot = {
      slot: 490_200_000,
      parent: 490_199_999,
      blockhash: HASH_A,
      lastValidBlockHeight: 490_200_150,
      fees: {
        slot: 490_200_000,
        source: "blood-svm",
        tiers: {
          economy: 2_000,
          standard: 18_000,
          fast: 88_000,
          turbo: 320_000,
          ultra: 1_500_000,
        },
      },
      live: null,
      schedule: null,
      updatedAt: now,
      blockhashUpdatedAt: now,
      feesUpdatedAt: now,
      liveUpdatedAt: null,
    };

    assert.equal(ingestBloodSocketPriorityFees(snap), true);
    // Default tier is "auto" (tracks fast p75 = 88_000 above 25_000 floor).
    assert.equal(getActivePriorityFeeMicroLamports(), 88_000);
    // Socket is not open yet -> polling fallback remains eligible.
    assert.equal(isPriorityFeeWsFresh(now + 1_000), false);

    // Once singleton socket opens, WS fees are fresh for 10s (pausing redundant 4s /api/fees polls).
    const unsub = subscribeBloodState(() => {});
    MockWebSocket.instances[0].emitOpen();
    assert.equal(isPriorityFeeWsFresh(now + 1_000), true);
    assert.equal(isPriorityFeeWsFresh(now + 11_000), false);
    unsub();
  } finally {
    bloodSocket.reset();
    (globalThis as { WebSocket: unknown }).WebSocket = originalWebSocket;
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = originalWindow;
    }
  }
});

// ---------------------------------------------------------------------------
// 6. `RpcWorkbench.tsx` Zero-Preflight `text/plain` & WS-First Guards
// ---------------------------------------------------------------------------

test("RpcWorkbench.tsx uses zero-preflight text/plain for Playground POST, preserves application/json in Copy curl, and subscribes to BloodSocket", () => {
  const src = readFileSync(resolve(WEB_ROOT, "src/components/rpc/RpcWorkbench.tsx"), "utf8");

  // Playground fetch must send CORS-safelisted `content-type: text/plain` (eliminates +67 ms OPTIONS preflight).
  const postBlock = /const postJsonRpc = async \(url: string\) => \{[\s\S]*?\};/.exec(src);
  assert.ok(postBlock, "RpcWorkbench.tsx must define postJsonRpc");
  assert.match(
    postBlock[0],
    /"content-type":\s*"text\/plain"/,
    'Playground postJsonRpc must send "content-type": "text/plain" to eliminate CORS preflight',
  );
  assert.doesNotMatch(
    postBlock[0],
    /application\/json/,
    "Playground postJsonRpc must not send application/json header",
  );

  // Copy curl snippet must keep standard `-H "Content-Type: application/json"` for external devs.
  const copyCurlBlock = /const handleCopyCurl = async \(\) => \{[\s\S]*?\};/.exec(src);
  assert.ok(copyCurlBlock, "RpcWorkbench.tsx must define handleCopyCurl");
  assert.ok(
    copyCurlBlock[0].includes('-H "Content-Type: application/json"'),
    'Copy curl snippet must preserve -H "Content-Type: application/json"',
  );

  // Normalized WS endpoint, WS-first telemetry + direct /v1/* fallback, and WS default Live Push Stream with SSE fallback.
  assert.ok(src.includes('"wss://rpc.bloodclient.app/ws"'));
  assert.ok(src.includes("subscribeBloodState"));
  assert.ok(src.includes('"/v1/live"'));
  assert.ok(src.includes('"/v1/fees"'));
  assert.ok(src.includes('"/v1/schedule"'));
  assert.ok(src.includes('useState<StreamMode>("ws")'));
  assert.ok(src.includes("onWsFallback"));
});

// ---------------------------------------------------------------------------
// 7. Slow Vercel API Route Bottleneck Fixes (`/api/coin`, `/api/schedule`, `/api/fees`, `/api/nodes`, `/api/stream`)
// ---------------------------------------------------------------------------

test("/api/coin queries Blood Node /market/of/<MINT> FIRST at 0-hop AMS before Heart fallback and pins fra1", async () => {
  ensureRouteResolveHooks();

  const coinRouteSrc = readFileSync(resolve(WEB_ROOT, "src/app/api/coin/route.ts"), "utf8");
  assert.match(coinRouteSrc, /export\s+const\s+preferredRegion\s*=\s*\[[^\]]*"fra1"/);
  const marketIdx = coinRouteSrc.indexOf("/market/of/");
  const heartIdx = coinRouteSrc.indexOf("${HEART_URL}/bank");
  assert.ok(marketIdx > 0 && heartIdx > marketIdx, "/api/coin must query /market/of/ before Heart /bank");

  const coinMod = (await import("../src/app/api/coin/route.ts")) as {
    preferredRegion: string[];
    GET: () => Promise<Response>;
  };
  assert.ok(coinMod.preferredRegion.includes("fra1"));

  const originalFetch = globalThis.fetch;
  const fetchedUrls: string[] = [];

  try {
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      fetchedUrls.push(url);
      if (url.includes(`/market/of/${BLOOD_MINT}`)) {
        const nowSec = Math.floor(Date.now() / 1000);
        return new Response(
          JSON.stringify({
            at: nowSec,
            since: nowSec - 3600,
            sol: 150,
            rows: [
              [
                BLOOD_MINT,
                "Blood",
                "BLOOD",
                nowSec - 1800,
                0.0042,
                0,
                1_000_000_000,
                50_000,
                1_200,
                15,
                2,
                1,
                100,
                nowSec - 900,
                POOL_ADDR,
              ],
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/bank")) {
        throw new Error("Heart /bank must NOT be called when Blood Node /market/of/<MINT> succeeds");
      }
      return new Response(JSON.stringify({}), { status: 404 });
    }) as typeof fetch;

    const res = await coinMod.GET();
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      coin: { mint: string; symbol: string; price: number; stage: string } | null;
    };
    assert.ok(body.coin);
    assert.equal(body.coin.mint, BLOOD_MINT);
    assert.equal(body.coin.symbol, "BLOOD");
    assert.equal(body.coin.price, 0.0042);
    assert.equal(body.coin.stage, "pool");
    assert.ok(fetchedUrls.some((u) => u.includes(`/market/of/${BLOOD_MINT}`)));
    assert.equal(
      fetchedUrls.some((u) => u.includes("/bank")),
      false,
      "Heart /bank must not block or be queried when Blood Node answers",
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("/api/schedule, /api/fees, /api/nodes, and /api/stream enforce EU region pinning, caching, and 400ms stream cadence", () => {
  const scheduleSrc = readFileSync(resolve(WEB_ROOT, "src/app/api/schedule/route.ts"), "utf8");
  assert.ok(scheduleSrc.includes('readState("/state/schedule", 10'));
  assert.ok(scheduleSrc.includes('readNode("/schedule", 10)'));
  assert.ok(scheduleSrc.includes("public, max-age=0, s-maxage=10, stale-while-revalidate=60"));

  const feesSrc = readFileSync(resolve(WEB_ROOT, "src/app/api/fees/route.ts"), "utf8");
  assert.ok(feesSrc.includes("public, max-age=0, s-maxage=2, stale-while-revalidate=10"));

  const nodesSrc = readFileSync(resolve(WEB_ROOT, "src/app/api/nodes/route.ts"), "utf8");
  assert.match(nodesSrc, /export\s+const\s+preferredRegion\s*=\s*\[[^\]]*"fra1"/);
  assert.ok(nodesSrc.includes("public, max-age=0, s-maxage=30, stale-while-revalidate=120"));

  const streamSrc = readFileSync(resolve(WEB_ROOT, "src/app/api/stream/route.ts"), "utf8");
  assert.match(streamSrc, /export\s+const\s+preferredRegion\s*=\s*\[[^\]]*"fra1"/);
  assert.match(streamSrc, /const\s+POLL_INTERVAL_MS\s*=\s*400;/);
});
