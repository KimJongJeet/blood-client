import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import * as nodeModule from "node:module";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  SCHEDULE_MAX,
  SCHEDULE_POST_MAX,
  SOCKET_DOOR_FORWARD,
  UPCOMING_MAX,
} from "../src/lib/docs/facts.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = resolve(__dirname, "..");

type ResolveHook = (
  specifier: string,
  context: { parentURL?: string },
  nextResolve: (specifier: string, context: { parentURL?: string }) => unknown,
) => unknown;

interface NodeModuleExports {
  BSCH_HEADER_LEN: number;
  BSCH_POST_MAX: number;
  BSCH_RECORD_LEN: number;
  BSCH_SCHEDULE_MAX: number;
  BSCH_VERSION: number;
  parseProphetStats: (raw: unknown) => {
    epoch: number;
    turns: number;
    strict: boolean;
    updates: number;
    hits: number;
    misses: number;
    strict_rejects: number;
    fallback_hunts: number;
    prewarmed: number;
    prewarm_hits: number;
    forward_fanouts: number;
    upcoming_warm: number;
    last_ms: number;
  } | null;
  parseBschHeader: (bytes: Uint8Array) => {
    version: 1;
    strict: boolean;
    flags: number;
    epoch: number;
    count: number;
  } | null;
  normalizeSchedulePayload: (
    stateRaw: unknown,
    nodeRaw: unknown,
  ) => {
    ok: boolean;
    source: string;
    epoch: number;
    strict: boolean;
    accuracyBps: number | null;
    verifiedTurns: number;
    matchedTurns: number;
    mismatchedTurns: number;
    totalStakeSol: number;
    activeValidators: number;
    nodeTurns: number;
    nodeHits: number;
    nodeMisses: number;
    strictRejects: number;
    upcoming: { turn: number; slot: number; leader: string; stake: number }[];
  };
}

interface ScheduleRouteExports {
  dynamic: string;
  GET: (request: Request) => Promise<Response>;
  OPTIONS: () => Promise<Response>;
}

let hooksRegistered = false;
let nodeModPromise: Promise<NodeModuleExports> | null = null;
let routeModPromise: Promise<ScheduleRouteExports> | null = null;

function ensureHooks(): void {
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
        return {
          shortCircuit: true,
          url: "data:text/javascript,export {};",
        };
      }
      if (specifier.startsWith("@/")) {
        const rel = specifier.slice(2);
        const candidates = [
          resolve(WEB_ROOT, "src", `${rel}.ts`),
          resolve(WEB_ROOT, "src", `${rel}.tsx`),
          resolve(WEB_ROOT, "src", rel),
        ];
        for (const candidate of candidates) {
          if (existsSync(candidate)) {
            return {
              shortCircuit: true,
              url: pathToFileURL(candidate).href,
            };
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
          return {
            shortCircuit: true,
            url: pathToFileURL(tsCandidate).href,
          };
        }
      }
      return nextResolve(specifier, context);
    },
  });
}

function loadNodeModule(): Promise<NodeModuleExports> {
  ensureHooks();
  nodeModPromise ??= import("../src/lib/node.ts") as unknown as Promise<NodeModuleExports>;
  return nodeModPromise;
}

function loadScheduleRoute(): Promise<ScheduleRouteExports> {
  ensureHooks();
  routeModPromise ??= import(
    "../src/app/api/schedule/route.ts"
  ) as unknown as Promise<ScheduleRouteExports>;
  return routeModPromise;
}

/** Builds a `BSCH` v1 binary frame matching `node/schedule.blood` and `state/src/schedule.rs`. */
function buildBschFrame(options: {
  magic?: string;
  version?: number;
  flags?: number;
  epoch: bigint | number;
  count: number;
  bodyByteLength?: number;
}): Uint8Array {
  const magic = options.magic ?? "BSCH";
  const version = options.version ?? 1;
  const flags = options.flags ?? 0;
  const bodyLen = options.bodyByteLength ?? options.count * 48;
  const buf = new Uint8Array(16 + bodyLen);
  for (let i = 0; i < 4; i++) {
    buf[i] = magic.charCodeAt(i) & 0xff;
  }
  buf[4] = version & 0xff;
  buf[5] = flags & 0xff;
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  view.setBigUint64(6, BigInt(options.epoch), true);
  view.setUint16(14, options.count & 0xffff, true);
  return buf;
}

/** Standard X.509 / ASN.1 OIDs that legitimately use 4 dotted numeric arcs (not IPv4 addresses). */
const ALLOWED_ASN1_OIDS = new Set([
  "1.3.101.110",
  "1.3.101.111",
  "1.3.101.112",
  "1.3.101.113",
  "2.5.4.3",
]);

function findLeakedIpv4(source: string, allowLoopback = false): string[] {
  const matches = source.matchAll(/\b(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\b/g);
  const found: string[] = [];
  for (const m of matches) {
    const full = m[0];
    if (ALLOWED_ASN1_OIDS.has(full)) continue;
    if (allowLoopback && full === "127.0.0.1") continue;
    const octets = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
    if (octets.every((n) => n >= 0 && n <= 255)) {
      const prev = source[(m.index ?? 0) - 1] ?? "";
      const next = source[(m.index ?? 0) + full.length] ?? "";
      if (prev === "." || next === ".") continue;
      found.push(full);
    }
  }
  return found;
}

// ---------------------------------------------------------------------------
// 1. `parseProphetStats` — valid, missing/null, and malformed coercion
// ---------------------------------------------------------------------------

test("parseProphetStats parses valid payloads, returns null for missing/older nodes, and coerces malformed fields safely", async () => {
  const { parseProphetStats } = await loadNodeModule();

  // Valid strict payload matching blood-node /live `prophet` JSON
  const valid = parseProphetStats({
    epoch: 762,
    turns: 256,
    strict: true,
    updates: 18,
    hits: 4_120,
    misses: 2,
    strict_rejects: 1,
    fallback_hunts: 3,
    prewarmed: 96,
    prewarm_hits: 91,
    forward_fanouts: 140,
    upcoming_warm: 4,
    last_ms: 1_760_000_123_456,
  });
  assert.deepEqual(valid, {
    epoch: 762,
    turns: 256,
    strict: true,
    updates: 18,
    hits: 4_120,
    misses: 2,
    strict_rejects: 1,
    fallback_hunts: 3,
    prewarmed: 96,
    prewarm_hits: 91,
    forward_fanouts: 140,
    upcoming_warm: 4,
    last_ms: 1_760_000_123_456,
  });

  // Valid audit (non-strict) zero-initialized payload
  const audit = parseProphetStats({
    epoch: 0,
    turns: 0,
    strict: false,
    updates: 0,
    hits: 0,
    misses: 0,
    strict_rejects: 0,
    fallback_hunts: 0,
    prewarmed: 0,
    prewarm_hits: 0,
    forward_fanouts: 0,
    upcoming_warm: 0,
    last_ms: 0,
  });
  assert.ok(audit);
  assert.equal(audit.strict, false);
  assert.equal(audit.turns, 0);

  // Older nodes without `prophet` or non-object values return null cleanly
  assert.equal(parseProphetStats(undefined), null);
  assert.equal(parseProphetStats(null), null);
  assert.equal(parseProphetStats("prophet"), null);
  assert.equal(parseProphetStats(42), null);
  assert.equal(parseProphetStats([]), null);
  assert.equal(parseProphetStats({}), null);
  assert.equal(parseProphetStats({ slot: 345_000_000, nodes: 1_200 }), null);

  // Malformed individual fields coerce cleanly to finite non-negative ints & strict boolean
  const coerced = parseProphetStats({
    epoch: 762.9,
    turns: 64.4,
    strict: "true", // truthy non-boolean must NOT enable strict mode
    updates: -10,
    hits: Number.NaN,
    misses: Number.POSITIVE_INFINITY,
    strict_rejects: Number.NEGATIVE_INFINITY,
    fallback_hunts: "99",
    prewarmed: 12.7,
    prewarm_hits: null,
    forward_fanouts: undefined,
    upcoming_warm: 3.8,
    last_ms: -1,
  });
  assert.deepEqual(coerced, {
    epoch: 762,
    turns: 64,
    strict: false,
    updates: 0,
    hits: 0,
    misses: 0,
    strict_rejects: 0,
    fallback_hunts: 0,
    prewarmed: 12,
    prewarm_hits: 0,
    forward_fanouts: 0,
    upcoming_warm: 3,
    last_ms: 0,
  });
});

// ---------------------------------------------------------------------------
// 2. `parseBschHeader` — exact `BSCH` v1 binary framing parity
// ---------------------------------------------------------------------------

test("parseBschHeader validates BSCH v1 strict/audit frames and rejects invalid magic, version, count, or length", async () => {
  const {
    BSCH_HEADER_LEN,
    BSCH_POST_MAX,
    BSCH_RECORD_LEN,
    BSCH_SCHEDULE_MAX,
    BSCH_VERSION,
    parseBschHeader,
  } = await loadNodeModule();

  assert.equal(BSCH_HEADER_LEN, 16);
  assert.equal(BSCH_RECORD_LEN, 48);
  assert.equal(BSCH_VERSION, 1);
  assert.equal(BSCH_SCHEDULE_MAX, 256);
  assert.equal(BSCH_POST_MAX, 65_536);

  // Valid audit frame (strict = false, 1 turn => 64 bytes)
  const auditFrame = buildBschFrame({ flags: 0, epoch: 760, count: 1 });
  assert.equal(auditFrame.byteLength, 16 + 48);
  assert.deepEqual(parseBschHeader(auditFrame), {
    version: 1,
    strict: false,
    flags: 0,
    epoch: 760,
    count: 1,
  });

  // Valid strict frame at max SCHEDULE_MAX (256 turns => 12,304 bytes)
  const strictMaxFrame = buildBschFrame({ flags: 1, epoch: 901, count: 256 });
  assert.equal(strictMaxFrame.byteLength, 16 + 256 * 48);
  assert.deepEqual(parseBschHeader(strictMaxFrame), {
    version: 1,
    strict: true,
    flags: 1,
    epoch: 901,
    count: 256,
  });

  // Subarray with non-zero byteOffset parses accurately
  const inner = buildBschFrame({ flags: 1, epoch: 812, count: 4 });
  const backing = new Uint8Array(inner.byteLength + 24);
  backing.set(inner, 11);
  const viewSlice = backing.subarray(11, 11 + inner.byteLength);
  assert.deepEqual(parseBschHeader(viewSlice), {
    version: 1,
    strict: true,
    flags: 1,
    epoch: 812,
    count: 4,
  });

  // Bad magic rejected
  assert.equal(parseBschHeader(buildBschFrame({ magic: "BTAP", epoch: 760, count: 1 })), null);
  assert.equal(parseBschHeader(buildBschFrame({ magic: "BS01", epoch: 760, count: 1 })), null);
  assert.equal(parseBschHeader(buildBschFrame({ magic: "\0\0\0\0", epoch: 760, count: 1 })), null);

  // Bad version rejected
  assert.equal(parseBschHeader(buildBschFrame({ version: 0, epoch: 760, count: 1 })), null);
  assert.equal(parseBschHeader(buildBschFrame({ version: 2, epoch: 760, count: 1 })), null);
  assert.equal(parseBschHeader(buildBschFrame({ version: 255, epoch: 760, count: 1 })), null);

  // count = 0 rejected (even when header length is exact 16B)
  assert.equal(parseBschHeader(buildBschFrame({ epoch: 760, count: 0, bodyByteLength: 0 })), null);

  // count > SCHEDULE_MAX (256) rejected
  assert.equal(parseBschHeader(buildBschFrame({ epoch: 760, count: 257 })), null);

  // Truncated frames rejected
  assert.equal(parseBschHeader(new Uint8Array(0)), null);
  assert.equal(parseBschHeader(new Uint8Array(15)), null);
  assert.equal(
    parseBschHeader(buildBschFrame({ epoch: 760, count: 3, bodyByteLength: 3 * 48 - 1 })),
    null,
  );

  // Oversized frames rejected
  assert.equal(
    parseBschHeader(buildBschFrame({ epoch: 760, count: 3, bodyByteLength: 3 * 48 + 1 })),
    null,
  );
  assert.equal(parseBschHeader(new Uint8Array(BSCH_POST_MAX + 1)), null);

  // Epoch above MAX_SAFE_INTEGER rejected cleanly
  assert.equal(
    parseBschHeader(buildBschFrame({ epoch: (1n << 63n), count: 1 })),
    null,
  );
});

// ---------------------------------------------------------------------------
// 3. `GET /api/schedule` — Zero-RPC live aggregation, headers, and degradation
// ---------------------------------------------------------------------------

test("GET /api/schedule merges blood-state + blood-node with X-Blood-Rpc-Calls: 0, caches 10s, and degrades gracefully without 500", async () => {
  const { GET, dynamic } = await loadScheduleRoute();
  assert.equal(dynamic, "force-dynamic");

  const originalFetch = globalThis.fetch;
  const originalNow = Date.now;
  let fakeNow = originalNow();
  Date.now = () => fakeNow;

  try {
    // Case C first (empty cache): Both upstreams restarting -> 503 with no-store (never 500)
    globalThis.fetch = (async () => {
      throw new Error("Upstream restarting");
    }) as typeof fetch;

    const resDown = await GET(
      new Request("http://localhost/api/schedule", { headers: { "x-forwarded-for": "10.0.0.3" } }),
    );
    assert.equal(resDown.status, 503);
    assert.equal(resDown.headers.get("cache-control"), "no-store");
    assert.equal(resDown.headers.get("x-blood-rpc-calls"), "0");
    assert.equal(resDown.headers.get("x-blood-source"), "blood-state+blood-node");
    const bodyDown = await resDown.json();
    assert.equal(bodyDown.ok, false);
    assert.equal(bodyDown.source, "unavailable");

    // Advance past the 10s in-memory TTL for Case B.
    fakeNow += 11_000;

    // Case B: blood-state restarting (network error), blood-node alive -> 200 degraded (never 500)
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/state/schedule")) {
        throw new Error("ECONNREFUSED");
      }
      return new Response(
        JSON.stringify({
          epoch: 765,
          strict: false,
          turns: 128,
          hits: 42,
          misses: 1,
          strict_rejects: 0,
          upcoming: [],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;

    const resNodeOnly = await GET(
      new Request("http://localhost/api/schedule", { headers: { "x-forwarded-for": "10.0.0.2" } }),
    );
    assert.equal(resNodeOnly.status, 200);
    assert.equal(resNodeOnly.headers.get("x-blood-rpc-calls"), "0");
    assert.equal(resNodeOnly.headers.get("x-blood-source"), "blood-state+blood-node");
    const bodyNodeOnly = await resNodeOnly.json();
    assert.equal(bodyNodeOnly.ok, true);
    assert.equal(bodyNodeOnly.source, "blood-node");
    assert.equal(bodyNodeOnly.epoch, 765);
    assert.equal(bodyNodeOnly.nodeTurns, 128);
    assert.equal(bodyNodeOnly.nodeHits, 42);
    assert.equal(bodyNodeOnly.accuracyBps, null);

    // Advance past the 10s in-memory TTL for Case A.
    fakeNow += 11_000;

    // Case A: Both blood-state and blood-node respond cleanly and stay cached for 10s
    const requestedUrls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      requestedUrls.push(url);
      if (url.endsWith("/state/schedule")) {
        return new Response(
          JSON.stringify({
            epoch: 765,
            strict: true,
            accuracyBps: 10_000,
            verifiedTurns: 120,
            matchedTurns: 120,
            mismatchedTurns: 0,
            totalStakeSol: 392_450_120.5,
            activeValidators: 1_412,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.endsWith("/schedule")) {
        return new Response(
          JSON.stringify({
            epoch: 765,
            strict: true,
            turns: 256,
            updates: 14,
            hits: 512,
            misses: 0,
            strict_rejects: 0,
            fallback_hunts: 0,
            last_ms: 1_760_000_200_000,
            upcoming: [
              {
                turn: 80_000_100,
                slot: 320_000_400,
                leader: "7Np41oeYqPefeNQEHSv1UDhYrehxin3NStELsSKCT4K2",
                stake: 4_500_000_000_000_000,
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      throw new Error(`Unexpected external fetch URL: ${url}`);
    }) as typeof fetch;

    const resOk = await GET(new Request("http://localhost/api/schedule", { headers: { "x-forwarded-for": "10.0.0.1" } }));
    assert.equal(resOk.status, 200);
    assert.equal(resOk.headers.get("x-blood-source"), "blood-state+blood-node");
    assert.equal(resOk.headers.get("x-blood-rpc-calls"), "0");
    assert.equal(
      resOk.headers.get("cache-control"),
      "public, max-age=0, s-maxage=10, stale-while-revalidate=60",
    );

    const bodyOk = await resOk.json();
    assert.deepEqual(bodyOk, {
      ok: true,
      source: "blood-state+blood-node",
      epoch: 765,
      strict: true,
      accuracyBps: 10_000,
      verifiedTurns: 120,
      matchedTurns: 120,
      mismatchedTurns: 0,
      totalStakeSol: 392_450_120.5,
      activeValidators: 1_412,
      nodeTurns: 256,
      nodeHits: 512,
      nodeMisses: 0,
      strictRejects: 0,
      upcoming: [
        {
          turn: 80_000_100,
          slot: 320_000_400,
          leader: "7Np41oeYqPefeNQEHSv1UDhYrehxin3NStELsSKCT4K2",
          stake: 4_500_000_000_000_000,
        },
      ],
    });
    assert.equal(requestedUrls.length, 2);
    assert.ok(requestedUrls.some((u) => u.endsWith("/state/schedule")));
    assert.ok(requestedUrls.some((u) => u.endsWith("/schedule")));

    // Second request within the 10s window reuses in-memory cached state + node responses (0 extra fetches).
    const resCached = await GET(
      new Request("http://localhost/api/schedule", { headers: { "x-forwarded-for": "10.0.0.4" } }),
    );
    assert.equal(resCached.status, 200);
    assert.equal(requestedUrls.length, 2);
  } finally {
    Date.now = originalNow;
    globalThis.fetch = originalFetch;
  }
});

// ---------------------------------------------------------------------------
// 3b. `normalizeSchedulePayload` — P2P manifest `chacha20-manifest` strict mode
// ---------------------------------------------------------------------------

test("normalizeSchedulePayload normalizes chacha20-manifest strict payload with 10000 bps and 645 active validators", async () => {
  const { normalizeSchedulePayload } = await loadNodeModule();

  // Snake-case wire payload from blood-state `/state/schedule` + blood-node `/schedule`
  const merged = normalizeSchedulePayload(
    {
      epoch: 963,
      source: "chacha20-manifest",
      strict: true,
      accuracy_bps: 10_000,
      verified_turns: 48,
      matched_turns: 48,
      mismatched_turns: 0,
      total_stake_sol: 412_345_678.9,
      active_validators: 645,
      upcoming: [
        {
          turn: 104_004_000,
          slot: 416_016_000,
          leader: "7Np41oeYqPefeNQEHSv1UDhYrehxin3NStELsSKCT4K2",
          stake: 5_250_000_000_000_000,
        },
      ],
    },
    {
      epoch: 963,
      strict: true,
      turns: 128,
      hits: 1_240,
      misses: 0,
      strict_rejects: 2,
      upcoming: [
        {
          turn: 104_004_001,
          slot: 416_016_004,
          leader: "GdnSyH3YtwcxFvQrVVJMm1JhTS4QVX7MFsX56uJLUfiZ",
          stake: 4_800_000_000_000_000,
        },
      ],
    },
  );

  assert.equal(merged.ok, true);
  assert.equal(merged.source, "blood-state+blood-node");
  assert.equal(merged.epoch, 963);
  assert.equal(merged.strict, true);
  assert.equal(merged.accuracyBps, 10_000);
  assert.equal(merged.verifiedTurns, 48);
  assert.equal(merged.matchedTurns, 48);
  assert.equal(merged.mismatchedTurns, 0);
  assert.equal(merged.totalStakeSol, 412_345_678.9);
  assert.equal(merged.activeValidators, 645);
  assert.equal(merged.nodeTurns, 128);
  assert.equal(merged.nodeHits, 1_240);
  assert.equal(merged.nodeMisses, 0);
  assert.equal(merged.strictRejects, 2);
  assert.deepEqual(merged.upcoming, [
    {
      turn: 104_004_001,
      slot: 416_016_004,
      leader: "GdnSyH3YtwcxFvQrVVJMm1JhTS4QVX7MFsX56uJLUfiZ",
      stake: 4_800_000_000_000_000,
    },
  ]);

  // CamelCase state-only fallback (`blood-node` restarting) still preserves strict manifest telemetry
  const stateOnly = normalizeSchedulePayload(
    {
      epoch: 963,
      source: "chacha20-manifest",
      strict: true,
      accuracyBps: 10_000,
      verifiedTurns: 64,
      matchedTurns: 64,
      mismatchedTurns: 0,
      totalStakeSol: 412_345_678.9,
      activeValidators: 645,
      upcoming: [
        {
          turn: 104_004_002,
          slot: 416_016_008,
          leader: "7Np41oeYqPefeNQEHSv1UDhYrehxin3NStELsSKCT4K2",
          stake: 5_250_000_000_000_000,
        },
      ],
    },
    null,
  );

  assert.equal(stateOnly.ok, true);
  assert.equal(stateOnly.source, "blood-state");
  assert.equal(stateOnly.epoch, 963);
  assert.equal(stateOnly.strict, true);
  assert.equal(stateOnly.accuracyBps, 10_000);
  assert.equal(stateOnly.activeValidators, 645);
  assert.equal(stateOnly.nodeTurns, 0);
  assert.equal(stateOnly.upcoming.length, 1);
  assert.equal(stateOnly.upcoming[0]?.turn, 104_004_002);
});

// ---------------------------------------------------------------------------
// 4. Docs constants, Zero-RPC route guard, and security/UI hygiene audit
// ---------------------------------------------------------------------------

test("facts.ts, QuicWritePath.tsx, Limits.tsx, and road.ts lock Prophet QUIC manifest docs and preserve all Part IDs", () => {
  assert.equal(SCHEDULE_MAX, 256);
  assert.equal(SCHEDULE_POST_MAX, 65_536);
  assert.equal(UPCOMING_MAX, 4);
  assert.equal(SOCKET_DOOR_FORWARD, 7);

  const chapterSrc = readFileSync(
    resolve(WEB_ROOT, "src/components/docs/chapters/QuicWritePath.tsx"),
    "utf8",
  );
  for (const partId of ["architecture", "handshake", "schedule", "packet", "telemetry"]) {
    assert.ok(
      chapterSrc.includes(`<Part id="${partId}">`),
      `QuicWritePath.tsx must preserve <Part id="${partId}">`,
    );
  }
  for (const token of [
    "Prophet QUIC",
    "VersionedEpochStakes",
    "incremental-snapshot",
    "state/src/manifest.rs",
    "state/src/snapshot.rs",
    "state/src/schedule.rs",
    "sum(vote_stakes) == total_stake == sum(node_stakes)",
    "SIMD-0180",
    "108,000",
    "chacha20-manifest",
    "strict: true",
    "strict_rejects",
    "0.00 ms",
    "ChaCha20",
    "WeightedIndex",
    "BSCH",
    "/internal/schedule",
    "SOCKET_DOOR_FORWARD",
    "UPCOMING_MAX",
    "SCHEDULE_MAX",
  ]) {
    assert.ok(chapterSrc.includes(token), `QuicWritePath.tsx must document ${token}`);
  }

  const limitsSrc = readFileSync(
    resolve(WEB_ROOT, "src/components/docs/chapters/Limits.tsx"),
    "utf8",
  );
  for (const partId of ["tables", "attacks", "open", "budget", "cost"]) {
    assert.ok(
      limitsSrc.includes(`<Part id="${partId}">`),
      `Limits.tsx must preserve <Part id="${partId}">`,
    );
  }
  for (const token of [
    'title="Three helpers that lie together"',
    "strict: true",
    "EpochStakes",
    "strict_rejects",
    "AGREE",
  ]) {
    assert.ok(limitsSrc.includes(token), `Limits.tsx must document ${token}`);
  }

  const roadSrc = readFileSync(resolve(WEB_ROOT, "src/lib/road.ts"), "utf8");
  for (const token of [
    "Prophet 0.00ms ChaCha20 schedule",
    "P2P manifest EpochStakes",
    "T..T+3 QUIC pre-warming",
    "node/schedule.blood",
    "state/src/schedule.rs",
    "state/src/manifest.rs",
  ]) {
    assert.ok(roadSrc.includes(token), `road.ts must document ${token}`);
  }
});

test('RpcBenchmark.tsx exposes id="speed-test" without promoting a top anchor in RpcWorkbench.tsx', () => {
  const benchmarkSrc = readFileSync(
    resolve(WEB_ROOT, "src/components/rpc/RpcBenchmark.tsx"),
    "utf8",
  );
  assert.ok(
    benchmarkSrc.includes('id="speed-test"'),
    'RpcBenchmark.tsx must expose id="speed-test"',
  );

  const workbenchSrc = readFileSync(
    resolve(WEB_ROOT, "src/components/rpc/RpcWorkbench.tsx"),
    "utf8",
  );
  assert.ok(
    !workbenchSrc.includes('href="#speed-test"'),
    "RpcWorkbench.tsx must keep Live Speed Test below the playground rather than linking it at the top",
  );
});

test("schedule route never touches external Solana/Helius RPC, and edited files contain zero leaked IPs, Fly URLs, emojis, or decorative pills", () => {
  const routeSrc = readFileSync(
    resolve(WEB_ROOT, "src/app/api/schedule/route.ts"),
    "utf8",
  );
  assert.ok(routeSrc.includes('"X-Blood-Rpc-Calls": "0"'), "route.ts must emit X-Blood-Rpc-Calls: 0");
  assert.ok(
    routeSrc.includes("blood-state+blood-node"),
    "route.ts must emit X-Blood-Source: blood-state+blood-node",
  );
  assert.doesNotMatch(
    routeSrc,
    /\bhelius\b|mainnet-beta\.solana\.com|from\s+["']@\/lib\/rpc["']|callBloodRpc|\brpc\s*\(/i,
    "schedule route must never invoke external Solana or Helius RPC",
  );

  const auditedFiles: ReadonlyArray<{ rel: string; allowLoopback?: boolean }> = [
    { rel: "src/lib/node.ts", allowLoopback: true },
    { rel: "src/app/api/schedule/route.ts" },
    { rel: "src/components/rpc/RpcWorkbench.tsx" },
    { rel: "src/components/rpc/RpcBenchmark.tsx" },
    { rel: "src/lib/docs/facts.ts" },
    { rel: "src/components/docs/chapters/QuicWritePath.tsx" },
    { rel: "src/components/docs/chapters/Limits.tsx" },
    { rel: "src/lib/road.ts" },
  ];

  const emojiRe = /\p{Extended_Pictographic}/u;
  const privateHostRe = /\bfly\.dev\b|\bflycast\b|\.[a-z0-9-]+\.internal\b/i;

  for (const { rel, allowLoopback } of auditedFiles) {
    const src = readFileSync(resolve(WEB_ROOT, rel), "utf8");
    const emojiMatch = emojiRe.exec(src);
    assert.equal(emojiMatch, null, `${rel} must not contain emojis (found "${emojiMatch?.[0] ?? ""}")`);

    const hostMatch = privateHostRe.exec(src);
    assert.equal(
      hostMatch,
      null,
      `${rel} must not leak private Fly or internal URLs (found "${hostMatch?.[0] ?? ""}")`,
    );

    const leakedIps = findLeakedIpv4(src, allowLoopback === true);
    assert.deepEqual(
      leakedIps,
      [],
      `${rel} must not leak bare-metal or private IPv4 addresses (found: ${leakedIps.join(", ")})`,
    );
  }

  // Ensure RpcWorkbench QUIC KPI card, QuicWritePath, and Limits use bare typography (no decorative pill badges)
  const workbenchSrc = readFileSync(
    resolve(WEB_ROOT, "src/components/rpc/RpcWorkbench.tsx"),
    "utf8",
  );
  assert.ok(workbenchSrc.includes("Prophet 0.00ms"), "RpcWorkbench must render Prophet 0.00ms sublabel");
  const kpiBlockMatch = /const kpiItems = useMemo\(\(\) => \{[\s\S]*?\}, \[[^\]]+\]\);/.exec(
    workbenchSrc,
  );
  assert.ok(kpiBlockMatch, "kpiItems memo must exist in RpcWorkbench.tsx");
  assert.doesNotMatch(
    kpiBlockMatch[0],
    /rounded-full|badge|pill/i,
    "QUIC KPI strip must use bare typography with zero pill badges",
  );

  for (const rel of [
    "src/components/docs/chapters/QuicWritePath.tsx",
    "src/components/docs/chapters/Limits.tsx",
  ]) {
    const docSrc = readFileSync(resolve(WEB_ROOT, rel), "utf8");
    assert.doesNotMatch(
      docSrc,
      /rounded-full|badge/i,
      `${rel} must not introduce decorative pill badges`,
    );
  }
});
