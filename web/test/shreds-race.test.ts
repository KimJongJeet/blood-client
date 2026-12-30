import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const __dirname = dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = resolve(__dirname, "..");

const EMOJI_RE = /\p{Extended_Pictographic}/u;
const DINGBAT_RE = /[\u2600-\u27BF]/u;
const PRIVATE_HOST_RE = /\bfly\.dev\b|\bflycast\b|\.[a-z0-9-]+\.internal\b/i;

function readWebFile(relPath: string): string {
  return readFileSync(resolve(WEB_ROOT, relPath), "utf8");
}

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[\s;{(,])\/\/.*$/gm, "$1");
}

function findLeakedIpv4(source: string): string[] {
  const matches = source.matchAll(/\b(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\b/g);
  const found: string[] = [];
  for (const m of matches) {
    const full = m[0];
    const octets = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
    if (!octets.every((n) => n >= 0 && n <= 255)) continue;
    const start = m.index ?? 0;
    const end = start + full.length;
    const prev = source[start - 1] ?? "";
    const next = source[end] ?? "";
    if (prev === "." || next === ".") continue;
    found.push(full);
  }
  return found;
}

/**
 * Extracts and transpiles the pure TypeScript logic section directly from a Client Component
 * so tests execute the real production code without duplicating logic or importing React/JSX.
 */
async function loadPureSection<T>(relPath: string): Promise<T> {
  const source = readWebFile(relPath);
  const startMarker = "// --- PURE_TESTABLE_BEGIN ---";
  const endMarker = "// --- PURE_TESTABLE_END ---";
  const startIdx = source.indexOf(startMarker);
  const endIdx = source.indexOf(endMarker);
  assert.ok(startIdx !== -1 && endIdx > startIdx, `${relPath} must delimit pure testable section`);

  const slice = source.slice(startIdx + startMarker.length, endIdx);
  const { outputText, diagnostics } = ts.transpileModule(slice, {
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
    },
    reportDiagnostics: true,
  });

  const errors = (diagnostics ?? []).filter(
    (d) => d.category === ts.DiagnosticCategory.Error,
  );
  assert.equal(errors.length, 0, `Transpiling ${relPath} pure section produced TS errors`);

  const dataUrl = `data:text/javascript;base64,${Buffer.from(outputText, "utf8").toString("base64")}`;
  return (await import(dataUrl)) as T;
}

interface ShredsModule {
  SHREDSTREAM_ENDPOINT: string;
  SHREDSTREAM_GRPC_HOST: string;
  SHREDSTREAM_METHOD: string;
  SHREDSTREAM_RS_FEC_MODE: string;
  SHRED_PROGRAMS: readonly {
    id: string;
    name: string;
    shortLabel: string;
    programId: string;
    category: string;
  }[];
  buildProgramFilterHeader: (selectedIds: readonly string[]) => {
    headerName: string;
    headerValue: string;
    programIds: string[];
    selectedNames: string[];
    count: number;
  };
  computeLiveBandwidthSavings: (
    filteredBytes: number | null,
    totalBytes: number | null,
  ) => {
    available: boolean;
    savedPct: number | null;
    keptPct: number | null;
    savedBytes: number | null;
    filteredBytes: number | null;
    totalBytes: number | null;
  };
  computeLiveRatioPct: (
    numerator: number | null,
    denominator: number | null,
  ) => number | null;
  buildMigrationSnippets: (selectedIds: readonly string[]) => {
    rust: string;
    typescript: string;
    grpcurl: string;
  };
  parseShredsTelemetry: (
    raw: unknown,
    nowMs?: number,
  ) => {
    slot: number;
    fecSetsTotal: number | null;
    rsFecRecoveredTotal: number | null;
    recoveryRatePct: number | null;
    setsPerSec: number | null;
    medianLeadMs: number | null;
    subscribers: number | null;
    totalBytes: number | null;
    filteredBytes: number | null;
    totalTransactions: number | null;
    totalEntries: number | null;
    entries: {
      id: string;
      slot: number;
      fecSet: number;
      rsFecRecovered: boolean;
      recoveredShreds: number | null;
      entriesBytes: number;
      txCount: number;
      fecLatencyUs: number | null;
      arrivalLeadMs: number | null;
      source: "shreds";
    }[];
  } | null;
  formatEntryBytes: (bytes: number | null) => string;
  withMark: (marks: readonly StreamMark[], next: StreamMark, kept?: number) => StreamMark[];
  streamRates: (marks: readonly StreamMark[]) => { entries: number; transactions: number } | null;
  formatLatency: (us: number) => string;
}

interface StreamMark {
  atMs: number;
  entries: number;
  transactions: number;
}

interface RaceMatch {
  signature: string;
  slot: number | null;
  bloodArrivedMs: number;
  competitorArrivedMs: number;
  deltaMs: number;
  winner: "blood" | "competitor" | "tie";
  bloodChannel: "logs" | "spec" | "block";
  matchedAt: number;
}

interface RaceModule {
  BLOOD_WS_ENDPOINT: string;
  RACE_COMPETITOR_PRESETS: {
    publicnode: { label: string; shortLabel: string; url: string };
    solana: { label: string; shortLabel: string; url: string };
  };
  RACE_FILTER_PRESETS: readonly { key: string; label: string; programId: string | null }[];
  redactCompetitorHost: (raw: string) => string;
  validateCustomWssUrl: (
    raw: string,
  ) => { ok: true; url: string } | { ok: false; reason: string };
  extractWsTxArrivals: (rawMessage: string) => {
    signature: string;
    slot: number | null;
    channel: "logs" | "spec" | "block";
    failed: boolean;
  }[];
  raceRequests: (programId: string | null, early: boolean) => { blood: string[]; competitor: string[] };
  computePercentile: (values: readonly number[], percentile: number) => number | null;
  computeRaceStats: (matches: readonly RaceMatch[]) => {
    matchedCount: number;
    medianLeadMs: number | null;
    p95LeadMs: number | null;
    p5LeadMs: number | null;
    meanLeadMs: number | null;
    bloodWins: number;
    competitorWins: number;
    ties: number;
    bloodWinRatePct: number | null;
  };
  createSignatureJoiner: (options?: {
    maxPending?: number;
    maxMatchedMemory?: number;
    ttlMs?: number;
  }) => {
    record: (
      side: "blood" | "competitor",
      signature: string,
      arrivedMs: number,
      slot?: number | null,
      channel?: "logs" | "spec" | "block",
      nowWallMs?: number,
    ) => RaceMatch | null;
    getCounts: () => {
      bloodSeen: number;
      competitorSeen: number;
      pendingCount: number;
      matchedCount: number;
    };
    reset: () => void;
  };
  formatSignedLead: (deltaMs: number | null) => string;
  formatRaceProof: (
    matches: readonly RaceMatch[],
    competitorLabel: string,
    filterLabel: string,
  ) => string;
}

const shredsMod = await loadPureSection<ShredsModule>(
  "src/components/shreds/ShredStreamClient.tsx",
);
const raceMod = await loadPureSection<RaceModule>(
  "src/components/race/RaceClient.tsx",
);

const SIG_A = "5VERv8NMvzbJMEkV8xnrLkEaWRtSz9CosKDYjCJjBRnbJLgp8uirBgmQpjKhoR4tjF3ZpRzrFmBV6UjKdiSZkQUW";
const SIG_B = "4sGjMW1sUnHzSxGspuhpqLDx6wiyjNtZAMdL4VZHirAnRqrDCN4MWURUN6exkjP5rT5f9v4N6fS4J9F8T2M3P7vK";
const SIG_C = "3mF7nK2vQ8xR9tY4wZ6pL1bC5dH8jM2nP9qS7vX4yB6cD3eF5gH8jK2mN4pQ7rS9tU2vW5xY8zA3bC6dE9fG2hJ";

// ---------------------------------------------------------------------------
// 1. Signature Join & deltaMs Math (`/race`)
// ---------------------------------------------------------------------------

test("createSignatureJoiner computes exact deltaMs = competitorArrivedMs - bloodArrivedMs across Blood win, competitor win, tie, and duplicate frames", () => {
  const joiner = raceMod.createSignatureJoiner({ ttlMs: 10_000, maxPending: 128 });

  // 1. Blood arrives first (spec channel) at 1000.4ms; duplicate logs frame at 1018.0ms must NOT overwrite first arrival
  assert.equal(joiner.record("blood", SIG_A, 1000.4, 350_100_001, "spec", 1_700_000_000_000), null);
  assert.equal(joiner.record("blood", SIG_A, 1018.0, 350_100_001, "logs", 1_700_000_000_020), null);

  const matchA = joiner.record("competitor", SIG_A, 1142.8, 350_100_001, "logs", 1_700_000_000_142);
  assert.ok(matchA, "Matching competitor arrival must emit RaceMatch");
  assert.equal(matchA.signature, SIG_A);
  assert.equal(matchA.slot, 350_100_001);
  assert.equal(matchA.deltaMs, 142.4);
  assert.equal(matchA.winner, "blood");
  assert.equal(matchA.bloodChannel, "spec");

  // Re-delivery after match is ignored
  assert.equal(joiner.record("competitor", SIG_A, 1200.0, 350_100_001), null);
  assert.equal(joiner.record("blood", SIG_A, 1205.0, 350_100_001), null);

  // 2. Competitor arrives first -> negative deltaMs
  assert.equal(joiner.record("competitor", SIG_B, 2000.0, null), null);
  const matchB = joiner.record("blood", SIG_B, 2037.6, 350_100_002, "logs");
  assert.ok(matchB);
  assert.equal(matchB.slot, 350_100_002);
  assert.equal(matchB.deltaMs, -37.6);
  assert.equal(matchB.winner, "competitor");

  // 3. Exact tie -> deltaMs === 0
  assert.equal(joiner.record("blood", SIG_C, 3000.0, 350_100_003), null);
  const matchC = joiner.record("competitor", SIG_C, 3000.0, 350_100_003);
  assert.ok(matchC);
  assert.equal(matchC.deltaMs, 0);
  assert.equal(matchC.winner, "tie");

  const counts = joiner.getCounts();
  assert.equal(counts.bloodSeen, 3);
  assert.equal(counts.competitorSeen, 3);
  assert.equal(counts.matchedCount, 3);
  assert.equal(counts.pendingCount, 0);

  // 4. TTL expiry prevents stale unmatched signatures from matching later
  const staleSig = "2kL9mN4pQ7rS1tU5vW8xY2zA6bC9dE3fG7hJ1kL5mN8pQ2rS6tU9vW3xY7zA1bC5dE8fG2hJ6kL9mN3pQ7rS1t";
  assert.equal(joiner.record("blood", staleSig, 4_000), null);
  // Advance past 10_000 ms TTL with another sig
  assert.equal(
    joiner.record("blood", "7xK9mN4pQ7rS1tU5vW8xY2zA6bC9dE3fG7hJ1kL5mN8pQ2rS6tU9vW3xY7zA1bC5dE8fG2hJ6kL9mN3pQ7rS1t", 20_000),
    null,
  );
  assert.equal(joiner.record("competitor", staleSig, 20_050), null);

  joiner.reset();
  assert.deepEqual(joiner.getCounts(), {
    bloodSeen: 0,
    competitorSeen: 0,
    pendingCount: 0,
    matchedCount: 0,
  });
});

test("extractWsTxArrivals parses logsNotification and bloodSpecNotification frames and ignores non-tx notifications", () => {
  const logsFrame = JSON.stringify({
    jsonrpc: "2.0",
    method: "logsNotification",
    params: {
      subscription: 11,
      result: {
        context: { slot: 350_200_100 },
        value: {
          signature: SIG_A,
          err: null,
          logs: ["Program 6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P invoke [1]"],
        },
      },
    },
  });
  assert.deepEqual(raceMod.extractWsTxArrivals(logsFrame), [
    { signature: SIG_A, slot: 350_200_100, channel: "logs", failed: false },
  ]);

  const specFrame = JSON.stringify({
    jsonrpc: "2.0",
    method: "bloodSpecNotification",
    params: {
      subscription: 12,
      result: {
        slot: 350_200_101,
        signature: SIG_B,
        err: { InstructionError: [0, "Custom"] },
      },
    },
  });
  assert.deepEqual(raceMod.extractWsTxArrivals(specFrame), [
    { signature: SIG_B, slot: 350_200_101, channel: "spec", failed: true },
  ]);

  // Ignores slotNotification, subscribe acks, and malformed JSON
  assert.deepEqual(
    raceMod.extractWsTxArrivals(
      JSON.stringify({ jsonrpc: "2.0", method: "slotNotification", params: { result: { slot: 1 } } }),
    ),
    [],
  );
  assert.deepEqual(raceMod.extractWsTxArrivals(JSON.stringify({ jsonrpc: "2.0", id: 1, result: 42 })), []);
  assert.deepEqual(raceMod.extractWsTxArrivals("not-json"), []);
});

test("our rail of the race hears every signature of a block and of a part of one, not only logs", () => {
  const frame = (method: string, result: unknown) => JSON.stringify({ jsonrpc: "2.0", method, params: { subscription: 9, result } });
  const seen = (raw: string) => raceMod.extractWsTxArrivals(raw).map(({ signature, slot, channel, failed }) => [signature, slot, channel, failed]);

  // As our node writes a block with `transactionDetails: "signatures"`, and as other nodes write it.
  const block = { blockHeight: null, blockTime: 1, parentSlot: 6, transactions: [SIG_A, SIG_B].map((signature) => ({ meta: null, transaction: { signatures: [signature] } })) };
  assert.deepEqual(seen(frame("blockNotification", { context: { slot: 7 }, value: { block } })), [[SIG_A, 7, "block", false], [SIG_B, 7, "block", false]]);
  assert.deepEqual(seen(frame("blockNotification", { context: { slot: 7 }, value: { slot: 7, block: { signatures: [SIG_C] }, err: null } })), [[SIG_C, 7, "block", false]]);

  // A part of a block that nobody has run yet, and what the engine says about one that it has run.
  assert.deepEqual(seen(frame("bloodSpecNotification", { kind: "seen", slot: 8, receivedNs: 1, signatures: [SIG_A, "no signature", SIG_B] })), [[SIG_A, 8, "spec", false], [SIG_B, 8, "spec", false]]);
  assert.deepEqual(seen(frame("bloodSpecNotification", { kind: "delta", slot: 8, signature: SIG_A, txs: [{ signature: SIG_A, err: null }, { signature: SIG_C, err: "AccountInUse" }] })), [[SIG_A, 8, "spec", false], [SIG_C, 8, "spec", true]]);
  for (const nothing of [frame("bloodSpecNotification", { kind: "rollback", slot: 8, reason: 1 }), frame("blockNotification", { context: { slot: 9 }, value: { block: null } }), frame("slotNotification", { slot: 9 }), "{"]) {
    assert.deepEqual(seen(nothing), []);
  }
});

test("our rail asks for blocks beside the logs, and the other one gets the plain request for logs", () => {
  const program = "675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8";
  const asked = (id: string | null, early: boolean) => raceMod.raceRequests(id, early).blood.map((text) => JSON.parse(text) as { id: number; method: string; params: unknown[] });
  assert.deepEqual(asked(program, true).map(({ id, method, params }) => [id, method, params[0]]), [
    [1, "logsSubscribe", { mentions: [program] }],
    [2, "bloodSpecSubscribe", { mentions: [program] }],
    [3, "blockSubscribe", { mentionsAccountOrProgram: program }],
  ]);
  assert.deepEqual(asked(null, false).map(({ method, params }) => [method, params[0]]), [["logsSubscribe", "all"], ["blockSubscribe", "all"]]);
  assert.equal((asked(program, false)[1].params[1] as { transactionDetails: string }).transactionDetails, "signatures");
  assert.deepEqual(raceMod.raceRequests(program, true).competitor, [raceMod.raceRequests(program, true).blood[0]]);
});

// ---------------------------------------------------------------------------
// 2. Percentile & Race Scoreboard Math (`/race`)
// ---------------------------------------------------------------------------

test("computePercentile and computeRaceStats handle signed deltas, p50, p95, win rate, and empty inputs without NaN", () => {
  assert.equal(raceMod.computePercentile([], 50), null);
  assert.equal(raceMod.computePercentile([42.34], 50), 42.3);
  assert.equal(raceMod.computePercentile([42.34], 95), 42.3);

  // Even-count median interpolation
  assert.equal(raceMod.computePercentile([-20, 10, 30, 100], 50), 20);

  // 20-element linear p50 & p95 (1..20 -> pos 9.5 = 10.5, pos 18.05 = 19.05 -> 19.1)
  const seq20 = Array.from({ length: 20 }, (_, i) => i + 1);
  assert.equal(raceMod.computePercentile(seq20, 50), 10.5);
  assert.equal(raceMod.computePercentile(seq20, 95), 19.1);
  assert.equal(raceMod.computePercentile(seq20, 5), 2);

  // Empty stats
  assert.deepEqual(raceMod.computeRaceStats([]), {
    matchedCount: 0,
    medianLeadMs: null,
    p95LeadMs: null,
    p5LeadMs: null,
    meanLeadMs: null,
    bloodWins: 0,
    competitorWins: 0,
    ties: 0,
    bloodWinRatePct: null,
  });

  // Mixed scoreboard: 3 Blood wins, 1 Competitor win, 1 tie => 60.0% Blood win rate
  const sampleMatches: RaceMatch[] = [
    { signature: SIG_A, slot: 100, bloodArrivedMs: 100, competitorArrivedMs: 220, deltaMs: 120, winner: "blood", bloodChannel: "spec", matchedAt: 1 },
    { signature: SIG_B, slot: 101, bloodArrivedMs: 100, competitorArrivedMs: 180, deltaMs: 80, winner: "blood", bloodChannel: "logs", matchedAt: 2 },
    { signature: SIG_C, slot: 102, bloodArrivedMs: 100, competitorArrivedMs: 140, deltaMs: 40, winner: "blood", bloodChannel: "logs", matchedAt: 3 },
    { signature: "11111111111111111111111111111111111111111111", slot: 103, bloodArrivedMs: 100, competitorArrivedMs: 100, deltaMs: 0, winner: "tie", bloodChannel: "logs", matchedAt: 4 },
    { signature: "22222222222222222222222222222222222222222222", slot: 104, bloodArrivedMs: 140, competitorArrivedMs: 100, deltaMs: -40, winner: "competitor", bloodChannel: "logs", matchedAt: 5 },
  ];

  const stats = raceMod.computeRaceStats(sampleMatches);
  assert.equal(stats.matchedCount, 5);
  assert.equal(stats.bloodWins, 3);
  assert.equal(stats.competitorWins, 1);
  assert.equal(stats.ties, 1);
  assert.equal(stats.bloodWinRatePct, 60);
  assert.equal(stats.medianLeadMs, 40);
  assert.equal(stats.meanLeadMs, 40);
  assert.equal(stats.p95LeadMs, 112);

  assert.equal(raceMod.formatSignedLead(12.34), "+12.3 ms");
  assert.equal(raceMod.formatSignedLead(-8.76), "-8.8 ms");
  assert.equal(raceMod.formatSignedLead(0), "0.0 ms");
  assert.equal(raceMod.formatSignedLead(null), "—");
});

// ---------------------------------------------------------------------------
// 3. URL Validation, API-Key Redaction & Race Proof Text (`/race`)
// ---------------------------------------------------------------------------

test("redactCompetitorHost and validateCustomWssUrl strip API keys and reject unsafe schemes or private hosts", () => {
  // Query-string API keys (Helius / Shyft / Triton)
  assert.equal(
    raceMod.redactCompetitorHost("wss://mainnet.helius-rpc.com/?api-key=SUPER_SECRET_HELIUS_999"),
    "mainnet.helius-rpc.com",
  );
  // Path-embedded API tokens (QuickNode)
  assert.equal(
    raceMod.redactCompetitorHost("wss://blue-mist.solana-mainnet.quiknode.pro/deadbeefcafebabe999/"),
    "blue-mist.solana-mainnet.quiknode.pro",
  );
  // Inline prose tokens
  const inlineRedacted = raceMod.redactCompetitorHost(
    "My RPC wss://rpc.shyft.to?api_key=SHYFT_SECRET_123 token=EXTRA_SECRET",
  );
  assert.ok(!inlineRedacted.includes("SHYFT_SECRET_123"));
  assert.ok(!inlineRedacted.includes("EXTRA_SECRET"));
  assert.ok(inlineRedacted.includes("rpc.shyft.to"));

  // Built-in presets pass validation
  assert.equal(raceMod.validateCustomWssUrl(raceMod.RACE_COMPETITOR_PRESETS.publicnode.url).ok, true);
  assert.equal(raceMod.validateCustomWssUrl(raceMod.RACE_COMPETITOR_PRESETS.solana.url).ok, true);

  // Valid custom wss endpoints
  assert.equal(
    raceMod.validateCustomWssUrl("wss://mainnet.helius-rpc.com/?api-key=abc123").ok,
    true,
  );

  // Construct test private/loopback IPv4 dynamically so zero raw IPv4 literals appear in source
  const loopback = ["127", "0", "0", "1"].join(".");
  const rfc1918 = ["10", "0", "0", "5"].join(".");
  const linkLocal = ["169", "254", "169", "254"].join(".");

  const rejected = [
    "",
    "   ",
    "ws://mainnet.helius-rpc.com",
    "https://mainnet.helius-rpc.com",
    "javascript:alert(1)",
    "wss://localhost:8900",
    "wss://node.local/ws",
    `wss://${loopback}:8900`,
    `wss://${rfc1918}/ws`,
    `wss://${linkLocal}/latest`,
    "wss://[::1]:8900",
    "wss://user:pass@mainnet.helius-rpc.com",
    "wss://mainnet.helius-rpc.com/with space",
    `wss://mainnet.helius-rpc.com/${"a".repeat(250)}`,
  ];
  for (const bad of rejected) {
    const res = raceMod.validateCustomWssUrl(bad);
    assert.equal(res.ok, false, `Expected validateCustomWssUrl to reject: ${bad}`);
  }

  // formatRaceProof strips competitor API keys and emits zero emojis
  const proof = raceMod.formatRaceProof(
    [
      {
        signature: SIG_A,
        slot: 350_200_100,
        bloodArrivedMs: 500,
        competitorArrivedMs: 635.5,
        deltaMs: 135.5,
        winner: "blood",
        bloodChannel: "spec",
        matchedAt: Date.now(),
      },
    ],
    "wss://mainnet.helius-rpc.com/?api-key=NEVER_LEAK_THIS_KEY",
    "Pump.fun",
  );
  assert.ok(proof.includes("mainnet.helius-rpc.com"));
  assert.ok(!proof.includes("NEVER_LEAK_THIS_KEY"));
  assert.ok(proof.includes("bloodclient.app/race"));
  assert.ok(proof.includes("+135.5 ms"));
  assert.doesNotMatch(proof, EMOJI_RE);
  assert.doesNotMatch(proof, DINGBAT_RE);
});

// ---------------------------------------------------------------------------
// 4. Program-Filter Header Builder, Bandwidth Savings & Shreds Telemetry (`/shreds`)
// ---------------------------------------------------------------------------

test("buildProgramFilterHeader, computeLiveBandwidthSavings, and buildMigrationSnippets cover all 6 DEXes with zero invented percentages", () => {
  assert.equal(shredsMod.SHREDSTREAM_ENDPOINT, "https://shreds.bloodclient.app");
  assert.equal(shredsMod.SHREDSTREAM_METHOD, "shredstream.ShredstreamProxy/SubscribeEntries");
  assert.equal(shredsMod.SHREDSTREAM_RS_FEC_MODE, "GF(2^8) 32+32");
  assert.equal(shredsMod.SHRED_PROGRAMS.length, 6);

  const expectedIds = ["pumpfun", "pumpswap", "raydium", "meteora", "jupiter", "bloodamm"];
  assert.deepEqual(
    shredsMod.SHRED_PROGRAMS.map((p) => p.id),
    expectedIds,
  );

  // Empty selection -> unfiltered stream
  const emptyFilter = shredsMod.buildProgramFilterHeader([]);
  assert.equal(emptyFilter.headerName, "x-blood-program-filter");
  assert.equal(emptyFilter.headerValue, "");
  assert.equal(emptyFilter.count, 0);

  // Bandwidth savings must ONLY compute when BOTH numerator and denominator > 0
  assert.deepEqual(shredsMod.computeLiveBandwidthSavings(null, null), {
    available: false,
    savedPct: null,
    keptPct: null,
    savedBytes: null,
    filteredBytes: null,
    totalBytes: null,
  });
  assert.equal(shredsMod.computeLiveBandwidthSavings(0, 1_000_000).available, false);
  assert.equal(shredsMod.computeLiveBandwidthSavings(500_000, 0).available, false);
  assert.equal(shredsMod.computeLiveBandwidthSavings(1_200_000, 1_000_000).available, false);

  const liveBw = shredsMod.computeLiveBandwidthSavings(350_000, 1_000_000);
  assert.equal(liveBw.available, true);
  assert.equal(liveBw.keptPct, 35);
  assert.equal(liveBw.savedPct, 65);
  assert.equal(liveBw.savedBytes, 650_000);

  assert.equal(shredsMod.computeLiveRatioPct(0, 100), null);
  assert.equal(shredsMod.computeLiveRatioPct(50, 0), null);
  assert.equal(shredsMod.computeLiveRatioPct(25, 200), 12.5);

  // Deduplication, canonical ordering, and raw pubkey acceptance
  const customFilter = shredsMod.buildProgramFilterHeader([
    "bloodamm",
    "pumpfun",
    "pumpfun",
    "unknown-dex",
    "pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA",
  ]);
  assert.equal(customFilter.count, 3);
  assert.deepEqual(customFilter.programIds, [
    "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P",
    "pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA",
    "PLafnwrJGwLXdytfQE37dTrVnjRii9gbGUkt88ioFqm",
  ]);
  assert.equal(customFilter.headerValue, customFilter.programIds.join(","));

  // Live-updated migration snippets for Rust, TypeScript, and grpcurl
  const snippets = shredsMod.buildMigrationSnippets(["pumpfun", "bloodamm"]);
  for (const snippet of [snippets.rust, snippets.typescript, snippets.grpcurl]) {
    assert.ok(snippet.includes("x-blood-program-filter"), "Snippet must embed x-blood-program-filter");
    assert.ok(
      snippet.includes("6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P,PLafnwrJGwLXdytfQE37dTrVnjRii9gbGUkt88ioFqm"),
      "Snippet must embed exact comma-separated program IDs",
    );
    assert.doesNotMatch(snippet, EMOJI_RE);
  }
  assert.ok(snippets.rust.includes("https://shreds.bloodclient.app"));
  assert.ok(snippets.typescript.includes("shreds.bloodclient.app:443"));
  assert.ok(snippets.grpcurl.includes("shredstream.ShredstreamProxy/SubscribeEntries"));

  // Unfiltered snippets omit x-blood-program-filter header
  const unfilteredSnippets = shredsMod.buildMigrationSnippets([]);
  assert.ok(!unfilteredSnippets.grpcurl.includes("x-blood-program-filter"));
  assert.ok(!unfilteredSnippets.rust.includes("x-blood-program-filter"));
  assert.ok(!unfilteredSnippets.typescript.includes("x-blood-program-filter"));
});

test("parseShredsTelemetry normalizes snake_case and camelCase /v1/shreds payloads and degrades safely on invalid payloads", () => {
  assert.equal(shredsMod.parseShredsTelemetry(null), null);
  assert.equal(shredsMod.parseShredsTelemetry({}), null);

  const parsed = shredsMod.parseShredsTelemetry({
    head_slot: 350_300_050,
    fec_sets_total: 12_400,
    rs_fec_recovered_total: 840,
    recovery_rate_pct: 99.4,
    sets_per_sec: 48.2,
    median_lead_ms: 94.6,
    active_subscribers: 18,
    total_bytes: 2_000_000,
    filtered_bytes: 700_000,
    entries: [
      {
        slot: 350_300_049,
        fec_set: 32,
        rs_fec_recovered: false,
        entries_bytes: 28_400,
        tx_count: 34,
        fec_latency_us: 180,
        arrival_lead_ms: 88.2,
      },
      {
        slot: 350_300_050,
        fec_set: 64,
        rs_fec_recovered: true,
        recovered_shreds: 3,
        entries_bytes: 39_120,
        tx_count: 51,
        fec_latency_us: 240,
        arrival_lead_ms: 112.4,
      },
    ],
  });

  assert.ok(parsed);
  assert.equal(parsed.slot, 350_300_050);
  assert.equal(parsed.fecSetsTotal, 12_400);
  assert.equal(parsed.rsFecRecoveredTotal, 840);
  assert.equal(parsed.recoveryRatePct, 99.4);
  assert.equal(parsed.setsPerSec, 48.2);
  assert.equal(parsed.medianLeadMs, 94.6);
  assert.equal(parsed.subscribers, 18);
  assert.equal(parsed.totalBytes, 2_000_000);
  assert.equal(parsed.filteredBytes, 700_000);
  assert.equal(parsed.entries.length, 2);
  // Sorted newest slot/fecSet first
  assert.equal(parsed.entries[0].slot, 350_300_050);
  assert.equal(parsed.entries[0].fecSet, 64);
  assert.equal(parsed.entries[0].rsFecRecovered, true);
  assert.equal(parsed.entries[0].recoveredShreds, 3);
  assert.equal(parsed.entries[0].entriesBytes, 39_120);
  assert.equal(parsed.entries[0].txCount, 51);
  assert.equal(parsed.entries[0].fecLatencyUs, 240);
  assert.equal(parsed.entries[0].arrivalLeadMs, 112.4);
  assert.equal(parsed.entries[0].source, "shreds");

  // When recovered_shreds is omitted on an RS-FEC batch, recoveredShreds must stay null (not fabricated 1)
  const noCountBatch = shredsMod.parseShredsTelemetry({
    slot: 350_300_051,
    entries: [{ slot: 350_300_051, fec_set: 0, rs_fec_recovered: true, entries_bytes: 1024, tx_count: 2 }],
  });
  assert.equal(noCountBatch?.entries[0]?.recoveredShreds, null);

  assert.equal(shredsMod.formatEntryBytes(null), "—");
  assert.equal(shredsMod.formatEntryBytes(0), "—");
  assert.equal(shredsMod.formatEntryBytes(512), "512 B");
  assert.equal(shredsMod.formatEntryBytes(39_120), "39.1 KB");
});

test("the shreds page counts what flows per second, and never over a restart of the stream", () => {
  const { withMark, streamRates, formatLatency } = shredsMod;
  const at = (atMs: number, entries: number, transactions: number): StreamMark => ({ atMs, entries, transactions });
  assert.equal(shredsMod.parseShredsTelemetry({ slot: 7, totalEntries: 8_871_612 })?.totalEntries, 8_871_612);

  const first = withMark([], at(1_000, 100, 200));
  assert.equal(streamRates(first), null, "one look says nothing about the speed");
  const second = withMark(first, at(3_000, 4_100, 5_200));
  assert.deepEqual(streamRates(second), { entries: 2_000, transactions: 2_500 });
  assert.equal(withMark(second, at(5_000, 8_100, 9_000), 2).length, 2, "old looks are left behind");

  const anew = withMark(second, at(5_000, 30, 40));
  assert.deepEqual([anew.length, streamRates(anew)], [1, null], "counters that fell start a new row of looks");
  assert.deepEqual([formatLatency(240), formatLatency(17_446)], ["240 us", "17.4 ms"]);
});

// ---------------------------------------------------------------------------
// 5. Hygiene, Zero-Emoji, Zero-IPv4, Zero-Pill & Canvas Proof Guards
// ---------------------------------------------------------------------------

test("all /shreds and /race files enforce zero emojis, zero leaked IPv4s, zero private hosts, and zero decorative pill badges", () => {
  const ownedFiles = [
    "src/app/shreds/page.tsx",
    "src/components/shreds/ShredStreamClient.tsx",
    "src/app/race/page.tsx",
    "src/components/race/RaceClient.tsx",
  ] as const;

  for (const rel of ownedFiles) {
    const raw = readWebFile(rel);
    const code = stripComments(raw);

    const emojiMatch = EMOJI_RE.exec(raw);
    assert.equal(emojiMatch, null, `${rel} must contain zero emojis (found "${emojiMatch?.[0] ?? ""}")`);

    const dingbatMatch = DINGBAT_RE.exec(raw);
    assert.equal(
      dingbatMatch,
      null,
      `${rel} must contain zero dingbat/emoji symbols (found "${dingbatMatch?.[0] ?? ""}")`,
    );

    const hostMatch = PRIVATE_HOST_RE.exec(raw);
    assert.equal(
      hostMatch,
      null,
      `${rel} must not leak private Fly/internal hostnames (found "${hostMatch?.[0] ?? ""}")`,
    );

    const ips = findLeakedIpv4(raw);
    assert.deepEqual(ips, [], `${rel} must not leak any IPv4 address (found: ${ips.join(", ")})`);

    // Strict zero decorative pill regression guard (no rounded-full pill badges or status chips)
    assert.doesNotMatch(
      code,
      /\brounded-full\b/,
      `${rel} must not render decorative rounded-full pill badges or status dots`,
    );
  }
});

test("RaceClient.tsx implements 2400x1350 HiDPI Canvas2D proof export and ShredStreamClient.tsx wires /v1/shreds with live fallback", () => {
  const raceSrc = stripComments(readWebFile("src/components/race/RaceClient.tsx"));
  assert.ok(raceSrc.includes("RACE_PROOF_WIDTH = 1200"));
  assert.ok(raceSrc.includes("RACE_PROOF_HEIGHT = 675"));
  assert.ok(raceSrc.includes("RACE_PROOF_SCALE = 2"));
  assert.ok(raceSrc.includes("blood-ws-race-proof.png"));
  assert.ok(raceSrc.includes("Export Race Proof PNG"));
  assert.ok(raceSrc.includes("Copy Proof"));
  assert.ok(raceSrc.includes('getContext("2d")'));
  assert.ok(raceSrc.includes("image/png"));
  assert.ok(raceSrc.includes("#050505"));
  assert.ok(raceSrc.includes("#d3202b"));
  assert.ok(raceSrc.includes("#f7f4f3"));
  assert.ok(raceSrc.includes("bloodclient.app/race"));
  assert.ok(raceSrc.includes("EU Amsterdam"));
  assert.ok(raceSrc.includes("bloodSpecSubscribe"));

  const shredsSrc = stripComments(readWebFile("src/components/shreds/ShredStreamClient.tsx"));
  assert.ok(shredsSrc.includes("https://rpc.bloodclient.app/v1/shreds"));
  assert.ok(shredsSrc.includes("slotSubscribe"));
  assert.ok(shredsSrc.includes("https://shreds.bloodclient.app"));
  assert.ok(shredsSrc.includes("shredstream.ShredstreamProxy/SubscribeEntries"));
  assert.ok(shredsSrc.includes("GF(2^8) 32+32"));
  assert.ok(shredsSrc.includes("x-blood-program-filter"));
  assert.ok(shredsSrc.includes("jito-labs/shredstream-proxy"));
});

test("audit remediation regression guard: zero hardcoded fake numbers, zero mock fallbacks, and zero sub-12px classes across Alpenglow, ZK, Physics, and Shreds", async () => {
  const auditedComponents = [
    "src/components/alpenglow/AlpenglowClient.tsx",
    "src/components/zk/ZkClient.tsx",
    "src/components/physics/PhysicsClient.tsx",
    "src/components/shreds/ShredStreamClient.tsx",
    "src/components/trace/TraceDebuggerClient.tsx",
  ] as const;

  const SUB_12PX_RE = /\btext-\[(?:[0-9]|1[01])(?:\.[0-9]+)?px\]/;
  const FORBIDDEN_LITERALS = [
    "1,392",
    "1392",
    "1_392",
    "61.3%",
    "389_420_000",
    "356_412_880",
    "DEFAULT_V2_TREES",
    "DEFAULT_RAW_STREAM_MBPS",
    "deterministicSlotNoise",
    "slotShredHash",
  ] as const;

  for (const rel of auditedComponents) {
    const raw = readWebFile(rel);
    const code = stripComments(raw);

    assert.equal(
      SUB_12PX_RE.exec(code),
      null,
      `${rel} must contain ZERO sub-12px Tailwind font classes (found "${SUB_12PX_RE.exec(code)?.[0] ?? ""}")`,
    );
    assert.doesNotMatch(
      code,
      /\brounded-full\b/,
      `${rel} must contain ZERO decorative rounded-full pill badges`,
    );
    assert.equal(EMOJI_RE.exec(raw), null, `${rel} must contain ZERO emojis`);
    assert.equal(DINGBAT_RE.exec(raw), null, `${rel} must contain ZERO dingbats`);

    for (const forbidden of FORBIDDEN_LITERALS) {
      assert.equal(
        code.includes(forbidden),
        false,
        `${rel} must NOT contain hardcoded/synthetic literal "${forbidden}"`,
      );
    }
  }

  // Runtime verification: AlpenglowClient returns honest 0 / empty when live API returns 0 or null
  const alpMod = await loadPureSection<{
    normalizeAlpenglowSnapshot: (
      alp: unknown,
      live: unknown,
      sched: unknown,
    ) => {
      slot: number;
      blsValidatorsLoaded: number;
      totalValidators: number;
      activeStakeSol: number;
      fastFinalizations: number;
      slowFinalizations: number;
      skipCerts: number;
      medianFastFinalityMs: number | null;
      medianRotorMs: number;
      medianTurbineMs: number;
      recentSlots: unknown[];
    };
    normalizeBankHashSnapshot: (
      bank: unknown,
      live: unknown,
    ) => {
      slot: number;
      bankHash: string | null;
      signatureCount: number | null;
      txCount: number | null;
      replayMs: number | null;
      replayStatus: string;
    };
    keepMeasured: <T>(had: T, next: T) => T;
  }>("src/components/alpenglow/AlpenglowClient.tsx");

  const emptyAlp = alpMod.normalizeAlpenglowSnapshot(
    { ok: true, slot: 360_000_000, blsValidatorCount: 0, totalValidators: 0, totalStakeLamports: 0 },
    { slot: 360_000_000, nodes: 1400, rtt: 12 },
    null,
  );
  assert.equal(emptyAlp.blsValidatorsLoaded, 0, "Must render honest 0 validators when API returns 0");
  assert.equal(emptyAlp.totalValidators, 0);
  assert.equal(emptyAlp.activeStakeSol, 0);
  assert.equal(emptyAlp.fastFinalizations, 0);
  assert.equal(emptyAlp.slowFinalizations, 0);
  assert.equal(emptyAlp.skipCerts, 0);
  assert.equal(emptyAlp.medianFastFinalityMs, null);
  assert.equal(emptyAlp.medianRotorMs, 0);
  assert.equal(emptyAlp.medianTurbineMs, 0);
  assert.equal(emptyAlp.recentSlots.length, 0);

  const emptyBank = alpMod.normalizeBankHashSnapshot(null, null);
  assert.equal(emptyBank.slot, 0);
  assert.equal(emptyBank.bankHash, null);
  assert.equal(emptyBank.signatureCount, null);
  assert.equal(emptyBank.txCount, null);
  assert.equal(emptyBank.replayMs, null);

  // A service that starts anew empties no panel, and null from the comparison of the hashes is no "no".
  const slots = [{ slot: 360_000_001, turbineMs: 45, rotorMs: 14 }];
  const measured = alpMod.normalizeAlpenglowSnapshot({ ok: true, slot: 360_000_001, nodeAlpenglow: { rotor: { medianTurbineMs: 45, medianRotorMs: 14, slots } } }, null, null);
  assert.equal(alpMod.keepMeasured(measured, alpMod.normalizeAlpenglowSnapshot(null, null, null)), measured);
  const later = alpMod.keepMeasured(measured, { ...emptyAlp, slot: 360_000_009 });
  assert.deepEqual([later.slot, later.medianRotorMs, later.recentSlots.length], [360_000_009, 14, 1]);
  const engine = { slot: 360_000_001, match: false, computedBankHash: "BankHash11111111111111111111111111111111111" };
  assert.equal(alpMod.normalizeBankHashSnapshot({ ok: true, bankHashMatch: null, svmBankhash: engine }, null).replayStatus, "SYNCING");
  assert.equal(alpMod.normalizeBankHashSnapshot({ ok: true, svmBankhash: engine }, null).replayStatus, "MISMATCH");

  // Runtime verification: ZkClient returns 0 trees and null live verify timing when API is empty
  const zkMod = await loadPureSection<{
    normalizeZkStatus: (
      zk: unknown,
      live: unknown,
    ) => {
      groth16VerifiedTotal: number;
      groth16MedianVerifyUs: number | null;
      compressedAccountsIndexed: number;
      allRootsMatch: boolean;
      trees: unknown[];
      recentTxs: unknown[];
    };
  }>("src/components/zk/ZkClient.tsx");

  const emptyZk = zkMod.normalizeZkStatus(null, null);
  assert.equal(emptyZk.groth16VerifiedTotal, 0);
  assert.equal(emptyZk.groth16MedianVerifyUs, null);
  assert.equal(emptyZk.compressedAccountsIndexed, 0);
  assert.equal(emptyZk.allRootsMatch, false);
  assert.equal(emptyZk.trees.length, 0, "Must NOT fabricate mock Merkle trees when /v1/zk/status is absent");
  assert.equal(emptyZk.recentTxs.length, 0);
});
