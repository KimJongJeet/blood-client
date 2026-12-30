import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  BLOOD_DIRECT_RPC_ENDPOINT,
  BLOOD_WS_ENDPOINT,
  buildRpcCapabilitySummary,
} from "../src/lib/blood-rpc.ts";
import {
  BLOOD_DIRECT_RPC_URL,
  BLOOD_SOCKET_WS_URL,
  BloodSocketClient,
} from "../src/lib/blood-socket.ts";
import {
  BENCHMARK_CASES,
  BENCHMARK_WARMUP_METHOD,
  DIRECT_BLOOD_RPC_ENDPOINT,
  executeRpcCall,
  FALLBACK_BLOOD_RPC_ENDPOINT,
  runRpcBenchmark,
} from "../src/lib/rpc-benchmark.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = resolve(__dirname, "..");

const EXPECTED_DIRECT_HTTP =
  process.env.NEXT_PUBLIC_RPC_URL?.trim() || "https://rpc.bloodclient.app";
const EXPECTED_DIRECT_WS =
  process.env.NEXT_PUBLIC_WS_URL?.trim() || "wss://rpc.bloodclient.app/ws";

const EU_PINNED_ROUTES = [
  "src/app/api/rpc/route.ts",
  "src/app/api/schedule/route.ts",
  "src/app/api/live/route.ts",
  "src/app/api/send/route.ts",
  "src/app/api/blockhash/route.ts",
  "src/app/api/fees/route.ts",
  "src/app/api/explorer/overview/route.ts",
  "src/app/api/explorer/block/[slot]/route.ts",
  "src/app/api/explorer/tx/[sig]/route.ts",
  "src/app/api/explorer/address/[address]/route.ts",
  "src/app/api/coins/route.ts",
  "src/app/api/wallet/[address]/route.ts",
] as const;

const ALLOWED_ASN1_OIDS = new Set([
  "1.3.101.110",
  "1.3.101.111",
  "1.3.101.112",
  "1.3.101.113",
  "2.5.4.3",
]);

function findLeakedIpv4(source: string, allowCidrPrefixes = false): string[] {
  const matches = source.matchAll(/\b(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\b/g);
  const found: string[] = [];
  for (const m of matches) {
    const full = m[0];
    if (ALLOWED_ASN1_OIDS.has(full)) continue;
    const octets = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
    if (!octets.every((n) => n >= 0 && n <= 255)) continue;
    const start = m.index ?? 0;
    const end = start + full.length;
    const prev = source[start - 1] ?? "";
    const next = source[end] ?? "";
    if (prev === "." || next === ".") continue;
    if (allowCidrPrefixes && /^\/\d{1,2}\b/.test(source.slice(end, end + 4))) continue;
    found.push(full);
  }
  return found;
}

function mockBloodResultFor(method: string): unknown {
  const resultByMethod: Record<string, unknown> = {
    getSlot: 355_000_120,
    getLatestBlockhash: { value: { blockhash: "EkSnNWid2cvwEVnVx9aBqawnmiCNiDgp3gUdkDPTKN1N" } },
    getBalance: { value: 2_500_000_000 },
    getTokenAccountsByOwner: { value: [{ pubkey: "1" }, { pubkey: "2" }] },
    getPriorityFeeEstimate: { priorityFeeLevels: { medium: 12_500 } },
    getAccountInfo: { value: { space: 82, lamports: 1_461_600 } },
  };
  return resultByMethod[method] ?? { value: 1 };
}

function extractUrl(input: string | URL | Request): string {
  return typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
}

// ---------------------------------------------------------------------------
// 1. Direct RPC Benchmark Contract & Automatic Fallback Behavior
// ---------------------------------------------------------------------------

test("rpc-benchmark.ts and blood-rpc.ts export direct https://rpc.bloodclient.app and wss://rpc.bloodclient.app/ws endpoints", () => {
  assert.equal(DIRECT_BLOOD_RPC_ENDPOINT, EXPECTED_DIRECT_HTTP);
  assert.equal(FALLBACK_BLOOD_RPC_ENDPOINT, "/api/rpc");
  assert.equal(BLOOD_DIRECT_RPC_ENDPOINT, EXPECTED_DIRECT_HTTP);
  assert.equal(BLOOD_WS_ENDPOINT, EXPECTED_DIRECT_WS);

  const summary = buildRpcCapabilitySummary();
  assert.equal(summary.wsEndpoint, BLOOD_WS_ENDPOINT);
  assert.doesNotMatch(DIRECT_BLOOD_RPC_ENDPOINT, /fly\.dev/i);
  assert.doesNotMatch(BLOOD_WS_ENDPOINT, /fly\.dev/i);
});

test("layout.tsx preconnects and dns-prefetches https://rpc.bloodclient.app cleanly in <head>", () => {
  const layoutSrc = readFileSync(resolve(WEB_ROOT, "src/app/layout.tsx"), "utf8");
  assert.ok(
    layoutSrc.includes('<link rel="preconnect" href="https://rpc.bloodclient.app" crossOrigin="anonymous" />'),
    "layout.tsx must preconnect to https://rpc.bloodclient.app with crossOrigin=\"anonymous\"",
  );
  assert.ok(
    layoutSrc.includes('<link rel="dns-prefetch" href="https://rpc.bloodclient.app" />'),
    "layout.tsx must dns-prefetch https://rpc.bloodclient.app",
  );
});

test("runRpcBenchmark hits DIRECT_BLOOD_RPC_ENDPOINT directly on success with symmetric warm-up and zero /api/rpc fallback calls", async () => {
  const originalFetch = globalThis.fetch;
  const bloodUrlsCalled: string[] = [];
  const bloodMethodsCalled: string[] = [];
  const peerMethodsCalled: string[] = [];

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = extractUrl(input);
    const body = JSON.parse(String(init?.body ?? "{}")) as { id: number; method: string };

    if (url === DIRECT_BLOOD_RPC_ENDPOINT || url === FALLBACK_BLOOD_RPC_ENDPOINT) {
      bloodUrlsCalled.push(url);
      bloodMethodsCalled.push(body.method);
      return new Response(
        JSON.stringify({ jsonrpc: "2.0", id: body.id, result: mockBloodResultFor(body.method) }),
        {
          status: 200,
          headers: {
            "content-type": "application/json",
            "x-blood-source": "blood-state",
            "x-blood-rpc-calls": "0",
            "x-blood-latency-ms": "0.05",
          },
        },
      );
    }

    peerMethodsCalled.push(body.method);
    return new Response(
      JSON.stringify({
        jsonrpc: "2.0",
        id: body.id,
        result: body.method === "getSlot" ? 355_000_120 : { value: 100 },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;

  try {
    const rows = await runRpcBenchmark({
      competitorUrl: "https://rpc.example.com/v1",
    });

    assert.equal(rows.length, BENCHMARK_CASES.length);
    assert.equal(bloodUrlsCalled.length, BENCHMARK_CASES.length + 1);
    assert.equal(bloodMethodsCalled[0], BENCHMARK_WARMUP_METHOD);
    assert.equal(peerMethodsCalled[0], BENCHMARK_WARMUP_METHOD);
    assert.equal(peerMethodsCalled.length, BENCHMARK_CASES.length + 1);
    assert.ok(
      bloodUrlsCalled.every((u) => u === DIRECT_BLOOD_RPC_ENDPOINT),
      `Expected every Blood request to hit ${DIRECT_BLOOD_RPC_ENDPOINT}, saw: ${bloodUrlsCalled.join(", ")}`,
    );
    assert.ok(
      rows.every(
        (r) =>
          r.blood.ok &&
          r.blood.bloodRpcCalls === 0 &&
          r.blood.bloodSource === "blood-state" &&
          r.blood.serverLatencyMs === 0.05,
      ),
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("runRpcBenchmark falls back automatically to /api/rpc on default network failure and stays pinned for remaining rows", async () => {
  const originalFetch = globalThis.fetch;
  const directAttempts: string[] = [];
  const fallbackAttempts: string[] = [];

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = extractUrl(input);
    const body = JSON.parse(String(init?.body ?? "{}")) as { id: number; method: string };

    if (url === DIRECT_BLOOD_RPC_ENDPOINT) {
      directAttempts.push(body.method);
      throw new TypeError("Failed to fetch");
    }

    if (url === FALLBACK_BLOOD_RPC_ENDPOINT) {
      fallbackAttempts.push(body.method);
      return new Response(
        JSON.stringify({ jsonrpc: "2.0", id: body.id, result: mockBloodResultFor(body.method) }),
        {
          status: 200,
          headers: {
            "content-type": "application/json",
            "x-blood-source": "blood-state",
            "x-blood-rpc-calls": "0",
            "x-blood-latency-ms": "2",
          },
        },
      );
    }

    return new Response(
      JSON.stringify({
        jsonrpc: "2.0",
        id: body.id,
        result: body.method === "getSlot" ? 355_000_120 : { value: 100 },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;

  try {
    const rows = await runRpcBenchmark({
      competitorUrl: "https://rpc.example.com/v1",
    });

    assert.equal(rows.length, BENCHMARK_CASES.length);
    assert.deepEqual(
      directAttempts,
      [BENCHMARK_WARMUP_METHOD],
      "Direct endpoint should only be probed once during warm-up before switching to /api/rpc fallback",
    );
    assert.equal(
      fallbackAttempts.length,
      BENCHMARK_CASES.length,
      "All 6 benchmark methods must complete cleanly via /api/rpc fallback",
    );
    assert.ok(rows.every((r) => r.blood.ok && r.blood.bloodRpcCalls === 0));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("runRpcBenchmark does NOT silently fall back to /api/rpc for explicit custom bloodEndpoint or HTTP status errors", async () => {
  const originalFetch = globalThis.fetch;
  const fallbackHits: string[] = [];

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = extractUrl(input);
    const body = JSON.parse(String(init?.body ?? "{}")) as { id: number; method: string };

    if (url === FALLBACK_BLOOD_RPC_ENDPOINT) {
      fallbackHits.push(body.method);
      return new Response(
        JSON.stringify({ jsonrpc: "2.0", id: body.id, result: mockBloodResultFor(body.method) }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }

    if (url === "https://custom-blood.example.com/rpc") {
      throw new TypeError("Failed to fetch");
    }

    if (url === DIRECT_BLOOD_RPC_ENDPOINT) {
      return new Response(
        JSON.stringify({ jsonrpc: "2.0", id: body.id, error: { code: -32000, message: "Upstream error" } }),
        { status: 502, headers: { "content-type": "application/json" } },
      );
    }

    return new Response(
      JSON.stringify({ jsonrpc: "2.0", id: body.id, result: 1 }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;

  try {
    const customRows = await runRpcBenchmark({
      competitorUrl: "https://rpc.example.com/v1",
      bloodEndpoint: "https://custom-blood.example.com/rpc",
    });
    assert.equal(customRows.length, BENCHMARK_CASES.length);
    assert.ok(customRows.every((r) => !r.blood.ok && r.blood.httpStatus === null));
    assert.equal(fallbackHits.length, 0, "Custom bloodEndpoint must never silently fall back to /api/rpc");

    const httpErrorRows = await runRpcBenchmark({
      competitorUrl: "https://rpc.example.com/v1",
    });
    assert.equal(httpErrorRows.length, BENCHMARK_CASES.length);
    assert.ok(httpErrorRows.every((r) => !r.blood.ok && r.blood.httpStatus === 502));
    assert.equal(fallbackHits.length, 0, "HTTP 502 from direct endpoint must not fall back to /api/rpc");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("executeRpcCall parses x-blood-edge-cache, x-blood-edge-colo, and x-blood-origin-ms when present and returns nulls when absent", async () => {
  const originalFetch = globalThis.fetch;

  try {
    // 1. Cloudflare Anycast Edge headers present (valid + fractional origin latency)
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: 355_000_200 }), {
        status: 200,
        headers: {
          "content-type": "application/json",
          "x-blood-source": "blood-state",
          "x-blood-rpc-calls": "0",
          "x-blood-latency-ms": "0.02",
          "x-blood-edge-cache": "HIT-L1",
          "x-blood-edge-colo": "IST",
          "x-blood-origin-ms": "14.376",
        },
      })) as typeof fetch;

    const edgeHit = await executeRpcCall({
      url: DIRECT_BLOOD_RPC_ENDPOINT,
      method: "getSlot",
      params: [{ commitment: "confirmed" }],
      requestId: 1,
      isBlood: true,
    });

    assert.equal(edgeHit.ok, true);
    assert.equal(edgeHit.bloodSource, "blood-state");
    assert.equal(edgeHit.bloodRpcCalls, 0);
    assert.equal(edgeHit.serverLatencyMs, 0.02);
    assert.equal(edgeHit.edgeCache, "HIT-L1");
    assert.equal(edgeHit.edgeColo, "IST");
    assert.equal(edgeHit.originLatencyMs, 14.38);

    // 2. STALE-L1 / invalid negative origin ms gracefully normalizes originLatencyMs to null
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ jsonrpc: "2.0", id: 2, result: 355_000_201 }), {
        status: 200,
        headers: {
          "content-type": "application/json",
          "x-blood-source": "blood-node",
          "x-blood-rpc-calls": "0",
          "x-blood-latency-ms": "0.03",
          "x-blood-edge-cache": "  STALE-L1  ",
          "x-blood-edge-colo": " FRA ",
          "x-blood-origin-ms": "-1.5",
        },
      })) as typeof fetch;

    const edgeStale = await executeRpcCall({
      url: DIRECT_BLOOD_RPC_ENDPOINT,
      method: "getSlot",
      params: [{ commitment: "confirmed" }],
      requestId: 2,
      isBlood: true,
    });

    assert.equal(edgeStale.ok, true);
    assert.equal(edgeStale.edgeCache, "STALE-L1");
    assert.equal(edgeStale.edgeColo, "FRA");
    assert.equal(edgeStale.originLatencyMs, null);

    // 3. Direct Amsterdam mode (edge headers absent)
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ jsonrpc: "2.0", id: 3, result: 355_000_202 }), {
        status: 200,
        headers: {
          "content-type": "application/json",
          "x-blood-source": "blood-state",
          "x-blood-rpc-calls": "0",
          "x-blood-latency-ms": "0.02",
        },
      })) as typeof fetch;

    const directHit = await executeRpcCall({
      url: DIRECT_BLOOD_RPC_ENDPOINT,
      method: "getSlot",
      params: [{ commitment: "confirmed" }],
      requestId: 3,
      isBlood: true,
    });

    assert.equal(directHit.ok, true);
    assert.equal(directHit.serverLatencyMs, 0.02);
    assert.equal(directHit.edgeCache, null);
    assert.equal(directHit.edgeColo, null);
    assert.equal(directHit.originLatencyMs, null);

    // 4. Competitor call (isBlood: false) ignores Blood/Edge headers
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ jsonrpc: "2.0", id: 4, result: 355_000_203 }), {
        status: 200,
        headers: {
          "content-type": "application/json",
          "x-blood-edge-cache": "HIT-L1",
          "x-blood-edge-colo": "EWR",
          "x-blood-origin-ms": "9.5",
        },
      })) as typeof fetch;

    const competitorHit = await executeRpcCall({
      url: "https://rpc.example.com/v1",
      method: "getSlot",
      params: [{ commitment: "confirmed" }],
      requestId: 4,
      isBlood: false,
    });

    assert.equal(competitorHit.ok, true);
    assert.equal(competitorHit.edgeCache, undefined);
    assert.equal(competitorHit.edgeColo, undefined);
    assert.equal(competitorHit.originLatencyMs, undefined);

    // 5. Network failure on Blood returns null defaults for edge telemetry fields
    globalThis.fetch = (async () => {
      throw new TypeError("Failed to fetch");
    }) as typeof fetch;

    const failedBlood = await executeRpcCall({
      url: DIRECT_BLOOD_RPC_ENDPOINT,
      method: "getSlot",
      params: [{ commitment: "confirmed" }],
      requestId: 5,
      isBlood: true,
    });

    assert.equal(failedBlood.ok, false);
    assert.equal(failedBlood.edgeCache, null);
    assert.equal(failedBlood.edgeColo, null);
    assert.equal(failedBlood.originLatencyMs, null);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// ---------------------------------------------------------------------------
// 2. RpcWorkbench & RpcBenchmark Direct Endpoint Wiring
// ---------------------------------------------------------------------------

test("RpcWorkbench.tsx uses direct https://rpc.bloodclient.app + wss://rpc.bloodclient.app/ws and omits top #speed-test link", () => {
  const workbenchSrc = readFileSync(
    resolve(WEB_ROOT, "src/components/rpc/RpcWorkbench.tsx"),
    "utf8",
  );
  assert.ok(
    workbenchSrc.includes('"https://rpc.bloodclient.app"'),
    'RpcWorkbench.tsx must reference "https://rpc.bloodclient.app"',
  );
  assert.ok(
    workbenchSrc.includes('"wss://rpc.bloodclient.app/ws"'),
    'RpcWorkbench.tsx must reference "wss://rpc.bloodclient.app/ws"',
  );
  assert.ok(
    workbenchSrc.includes('"/api/rpc"'),
    'RpcWorkbench.tsx must preserve "/api/rpc" fallback endpoint',
  );
  assert.ok(
    !workbenchSrc.includes('href="#speed-test"'),
    'RpcWorkbench.tsx must not render href="#speed-test" above the fold',
  );

  const benchmarkSrc = readFileSync(
    resolve(WEB_ROOT, "src/components/rpc/RpcBenchmark.tsx"),
    "utf8",
  );
  assert.ok(
    benchmarkSrc.includes("DIRECT_BLOOD_RPC_ENDPOINT"),
    "RpcBenchmark.tsx must wire DIRECT_BLOOD_RPC_ENDPOINT",
  );
  assert.ok(
    benchmarkSrc.includes('id="speed-test"'),
    'RpcBenchmark.tsx must keep id="speed-test" section anchor',
  );
});

// ---------------------------------------------------------------------------
// 3. EU-Pinned Vercel Region Configuration (12 API Routes)
// ---------------------------------------------------------------------------

test('all 12 EU-pinned API routes declare export const preferredRegion containing "fra1"', () => {
  assert.equal(EU_PINNED_ROUTES.length, 12);

  const regionExportRe = /export\s+const\s+preferredRegion\s*=\s*([^;\n]+)/;

  for (const rel of EU_PINNED_ROUTES) {
    const absPath = resolve(WEB_ROOT, rel);
    assert.equal(existsSync(absPath), true, `EU-pinned route file must exist: ${rel}`);
    const src = readFileSync(absPath, "utf8");
    const match = regionExportRe.exec(src);
    assert.ok(match, `${rel} must export preferredRegion`);
    assert.ok(
      /["']fra1["']/.test(match[1]),
      `${rel} preferredRegion must include "fra1" (found: ${match[1].trim()})`,
    );
  }
});

// ---------------------------------------------------------------------------
// 4. Docs (BloodRpcApi.tsx) & Roadmap (road.ts) Direct RPC Parity
// ---------------------------------------------------------------------------

test("BloodRpcApi.tsx preserves all Part IDs and documents direct Amsterdam Rust JSON-RPC 2.0", () => {
  const docSrc = readFileSync(
    resolve(WEB_ROOT, "src/components/docs/chapters/BloodRpcApi.tsx"),
    "utf8",
  );

  for (const partId of ["endpoints", "methods", "fees", "websocket", "quickstart"]) {
    assert.ok(
      docSrc.includes(`<Part id="${partId}">`),
      `BloodRpcApi.tsx must preserve <Part id="${partId}">`,
    );
  }

  for (const token of [
    "https://rpc.bloodclient.app",
    "wss://rpc.bloodclient.app",
    "wss://rpc.bloodclient.app/ws",
    "state/src/rpc.rs",
    "state/src/ws.rs",
    "Caddy",
    "HTTP/3",
    "HTTP/2",
    "alpn=h3,h2",
    "HyperClockCache",
    "HotAccountCache",
    "MintDecimalsCache",
    "batched_multi_get_cf_opt",
    "tpu_forwards_quic",
    "Tap.confirm_from_lane",
    "Amsterdam",
    "X-Blood-Rpc-Calls",
    "X-Blood-Latency-Ms",
    "X-Blood-Edge-Cache",
    "X-Blood-Edge-Colo",
    "X-Blood-Origin-Ms",
    "edge/",
    "https://bloodclient.app/api/rpc",
    "fra1",
  ]) {
    assert.ok(docSrc.includes(token), `BloodRpcApi.tsx must document ${token}`);
  }

  const roadSrc = readFileSync(resolve(WEB_ROOT, "src/lib/road.ts"), "utf8");
  for (const token of [
    "https://rpc.bloodclient.app",
    "wss://rpc.bloodclient.app",
    "state/src/rpc.rs",
    "Amsterdam",
    "Prophet 0.00ms ChaCha20 schedule",
    "P2P manifest EpochStakes",
    "T..T+3 QUIC pre-warming",
    "state/src/schedule.rs",
    "state/src/manifest.rs",
    "HotAccountCache",
    "HyperClockCache",
    "edge/",
  ]) {
    assert.ok(roadSrc.includes(token), `road.ts must preserve/document ${token}`);
  }

  const releasePath = resolve(WEB_ROOT, "..", "scripts/release.mjs");
  if (existsSync(releasePath)) {
    const releaseSrc = readFileSync(releasePath, "utf8");
    assert.ok(releaseSrc.includes('copy(join(ROOT, "edge"), "edge")'), "release.mjs must mirror edge/");
    assert.ok(
      releaseSrc.includes('copy(join(ROOT, "blood-edge"), "blood-edge")'),
      "release.mjs must mirror blood-edge/",
    );
    assert.ok(
      releaseSrc.includes('copy(join(ROOT, "deploy", "edge"), join("deploy", "edge"))'),
      "release.mjs must mirror deploy/edge/ templates",
    );
    assert.ok(releaseSrc.includes("\\.wrangler"), "release.mjs must exclude .wrangler");
    assert.ok(releaseSrc.includes("\\.dev\\.vars"), "release.mjs must exclude .dev.vars");
  } else {
    // Public repository checkout: scripts/release.mjs stays private-only because it holds
    // rewrite rules for private hostnames/IPs. Verify the mirrored public outputs directly.
    assert.equal(existsSync(resolve(WEB_ROOT, "..", "edge")), true, "public repo must include edge/");
    assert.equal(
      existsSync(resolve(WEB_ROOT, "..", "blood-edge")),
      true,
      "public repo must include blood-edge/",
    );
    assert.equal(
      existsSync(resolve(WEB_ROOT, "..", "deploy/edge")),
      true,
      "public repo must include deploy/edge/",
    );
    assert.equal(
      existsSync(resolve(WEB_ROOT, "..", "edge/.wrangler")),
      false,
      "public repo must exclude edge/.wrangler",
    );
    assert.equal(
      existsSync(resolve(WEB_ROOT, "..", "edge/.dev.vars")),
      false,
      "public repo must exclude edge/.dev.vars",
    );
  }
});

// ---------------------------------------------------------------------------
// 4b. Wave A + Wave B Zero-Preflight `text/plain`, `/v1/*`, & `blood-socket`
// ---------------------------------------------------------------------------

test("BloodSocket uses zero-preflight Content-Type: text/plain on HTTP fallback and multiplexes bloodStateSubscribe + unary WS RPC", async () => {
  assert.equal(BLOOD_DIRECT_RPC_URL, EXPECTED_DIRECT_HTTP);
  assert.equal(BLOOD_SOCKET_WS_URL, EXPECTED_DIRECT_WS);

  const seenHttp: { url: string; contentType: string | null; method: string }[] = [];
  const sentFrames: string[] = [];

  const mockWs: {
    readyState: number;
    send: (data: string) => void;
    close: () => void;
    onopen: (() => void) | null;
    onmessage: ((ev: { data: string }) => void) | null;
    onerror: (() => void) | null;
    onclose: (() => void) | null;
  } = {
    readyState: 0,
    send(data: string) {
      sentFrames.push(data);
    },
    close() {
      this.readyState = 3;
    },
    onopen: null,
    onmessage: null,
    onerror: null,
    onclose: null,
  };

  const client = new BloodSocketClient({
    wsUrl: EXPECTED_DIRECT_WS,
    rpcUrl: EXPECTED_DIRECT_HTTP,
    fallbackRpcUrl: "/api/rpc",
    fetcher: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = extractUrl(input);
      const headers = new Headers(init?.headers);
      const parsed = JSON.parse(String(init?.body ?? "{}")) as { id: number; method: string };
      seenHttp.push({ url, contentType: headers.get("content-type"), method: parsed.method });
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: parsed.id, result: 490_500_000 }), {
        status: 200,
        headers: {
          "content-type": "application/json",
          "x-blood-source": "blood-state",
          "x-blood-rpc-calls": "0",
          "x-blood-latency-ms": "0.02",
        },
      });
    }) as typeof fetch,
    webSocketFactory: () => mockWs as unknown as WebSocket,
  });

  // Closed WS -> zero-preflight POST text/plain directly to https://rpc.bloodclient.app
  const httpRes = await client.callRpc<number>("getSlot", [{ commitment: "confirmed" }]);
  assert.equal(httpRes.transport, "http");
  assert.equal(httpRes.result, 490_500_000);
  assert.equal(httpRes.rpcCalls, "0");
  assert.equal(seenHttp.length, 1);
  assert.equal(seenHttp[0].url, EXPECTED_DIRECT_HTTP);
  assert.equal(seenHttp[0].contentType, "text/plain");

  // Open WS -> auto-subscribes bloodStateSubscribe and serves multiplexed unary RPC with zero HTTP calls
  const unsub = client.subscribeState(() => {});
  mockWs.readyState = 1;
  mockWs.onopen?.();
  assert.equal(JSON.parse(sentFrames[0]).method, "bloodStateSubscribe");

  const rpcPromise = client.callRpc<number>("getSlot", [{ commitment: "confirmed" }], 2_000);
  const req = JSON.parse(sentFrames[1]) as { id: number; method: string };
  assert.equal(req.method, "getSlot");
  mockWs.onmessage?.({
    data: JSON.stringify({ jsonrpc: "2.0", id: req.id, result: 490_500_001 }),
  });

  const wsRes = await rpcPromise;
  assert.equal(wsRes.transport, "ws");
  assert.equal(wsRes.result, 490_500_001);
  assert.equal(seenHttp.length, 1);

  unsub();
  client.reset();
});

test("state/src/http.rs, RpcWorkbench.tsx, carry.ts, docs, and road.ts wire /v1/* GET routes, text/plain, and Wave A + Wave B surfaces", () => {
  const httpRs = readFileSync(resolve(WEB_ROOT, "..", "state/src/http.rs"), "utf8");
  for (const route of [
    '"/v1/slot"',
    '"/v1/blockhash"',
    '"/v1/fees"',
    '"/v1/schedule"',
    '"/v1/live"',
    '"/v1/overview"',
    '"/v1/tx/:sig"',
    '"/v1/block/:slot"',
    "handle_rpc_get",
  ]) {
    assert.ok(httpRs.includes(route), `state/src/http.rs must expose ${route}`);
  }

  const workbenchSrc = readFileSync(
    resolve(WEB_ROOT, "src/components/rpc/RpcWorkbench.tsx"),
    "utf8",
  );
  assert.match(
    workbenchSrc,
    /"content-type":\s*"text\/plain"/,
    'RpcWorkbench.tsx must send zero-preflight "content-type": "text/plain"',
  );
  for (const token of ['"/v1/fees"', '"/v1/live"', '"/v1/schedule"', "subscribeBloodState"]) {
    assert.ok(workbenchSrc.includes(token), `RpcWorkbench.tsx must reference ${token}`);
  }

  const carrySrc = readFileSync(resolve(WEB_ROOT, "src/lib/carry.ts"), "utf8");
  assert.ok(carrySrc.includes("/v1/blockhash"), "carry.ts must wire /v1/blockhash fallback");

  const docSrc = readFileSync(
    resolve(WEB_ROOT, "src/components/docs/chapters/BloodRpcApi.tsx"),
    "utf8",
  );
  for (const token of [
    "7950X",
    "60 GiB",
    "48 GiB",
    "OwnerTokenIndex",
    "zstd",
    "0.37 ms",
    "FeeOracle",
    "BTAP v2",
    "?early=1",
    "bloodStateSubscribe",
    "/v1/slot",
    "text/plain",
    "blood-edge/",
    "0.005 ms",
    "2.5 s",
    "accountSubscribe",
    "Prophet QUIC",
  ]) {
    assert.ok(docSrc.includes(token), `BloodRpcApi.tsx must document Wave A/B feature ${token}`);
  }

  const roadSrc = readFileSync(resolve(WEB_ROOT, "src/lib/road.ts"), "utf8");
  for (const token of [
    "60 GiB",
    "OwnerTokenIndex",
    "zstd",
    "0.37 ms",
    "BTAP v2",
    "bloodStateSubscribe",
    "blood-edge/",
    "deploy/edge/",
    "0.005 ms",
    "Prophet QUIC",
  ]) {
    assert.ok(roadSrc.includes(token), `road.ts must document Wave A/B feature ${token}`);
  }
});

// ---------------------------------------------------------------------------
// 5. Security & Visual Hygiene Audit (Zero Emojis, IPs, Fly URLs, or Pills)
// ---------------------------------------------------------------------------

test("all touched direct-RPC, API route, docs, and roadmap files contain zero emojis, leaked IPs, Fly URLs, or decorative pills", () => {
  const auditedFiles: ReadonlyArray<{ rel: string; allowCidrPrefixes?: boolean }> = [
    { rel: "src/components/docs/chapters/BloodRpcApi.tsx" },
    { rel: "src/lib/road.ts" },
    { rel: "src/components/rpc/RpcWorkbench.tsx" },
    { rel: "src/components/rpc/RpcBenchmark.tsx" },
    { rel: "src/lib/rpc-benchmark.ts", allowCidrPrefixes: true },
    { rel: "src/lib/blood-rpc.ts" },
    ...EU_PINNED_ROUTES.map((rel) => ({ rel })),
  ];

  const emojiRe = /\p{Extended_Pictographic}/u;
  const privateHostRe = /\bfly\.dev\b|\bflycast\b|\.[a-z0-9-]+\.internal\b/i;

  for (const { rel, allowCidrPrefixes } of auditedFiles) {
    const src = readFileSync(resolve(WEB_ROOT, rel), "utf8");

    const emojiMatch = emojiRe.exec(src);
    assert.equal(
      emojiMatch,
      null,
      `${rel} must not contain emojis (found "${emojiMatch?.[0] ?? ""}")`,
    );

    const hostMatch = privateHostRe.exec(src);
    assert.equal(
      hostMatch,
      null,
      `${rel} must not leak Fly or internal hostnames (found "${hostMatch?.[0] ?? ""}")`,
    );

    const leakedIps = findLeakedIpv4(src, allowCidrPrefixes === true);
    assert.deepEqual(
      leakedIps,
      [],
      `${rel} must not leak IPv4 addresses (found: ${leakedIps.join(", ")})`,
    );
  }

  for (const uiRel of [
    "src/components/docs/chapters/BloodRpcApi.tsx",
    "src/lib/road.ts",
    "src/components/rpc/RpcWorkbench.tsx",
    "src/components/rpc/RpcBenchmark.tsx",
  ]) {
    const src = readFileSync(resolve(WEB_ROOT, uiRel), "utf8");
    assert.doesNotMatch(
      src,
      /rounded-full|\bbadge\b|\bpill\b/i,
      `${uiRel} must not contain decorative pill badges`,
    );
  }
});
