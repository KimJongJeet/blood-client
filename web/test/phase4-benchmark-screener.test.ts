import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { type Candle, mergeCandleSeries } from "../src/lib/candles.ts";
import {
  BENCHMARK_CASES,
  type BenchmarkRowResult,
  COMPETITOR_PRESETS,
  computeBenchmarkSummary,
  formatBenchmarkProof,
  runRpcBenchmark,
  validateCustomRpcUrl,
} from "../src/lib/rpc-benchmark.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = resolve(__dirname, "..");

function makeRow(overrides: {
  id?: string;
  method?: string;
  bloodOk?: boolean;
  bloodMs?: number;
  bloodRpcCalls?: number | null;
  bloodSource?: string | null;
  bloodError?: string | null;
  compOk?: boolean;
  compMs?: number;
  compStatus?: number | null;
  compError?: string | null;
}): BenchmarkRowResult {
  const id = overrides.id ?? "getSlot";
  const method = overrides.method ?? id;
  const bloodOk = overrides.bloodOk ?? true;
  const bloodMs = overrides.bloodMs ?? 12;
  const compOk = overrides.compOk ?? true;
  const compMs = overrides.compMs ?? 120;
  const speedup =
    bloodOk && compOk && bloodMs > 0 ? Math.round((compMs / bloodMs) * 10) / 10 : null;

  return {
    id,
    label: method,
    method,
    detail: `Benchmark for ${method}`,
    blood: {
      ok: bloodOk,
      ms: bloodMs,
      httpStatus: bloodOk ? 200 : 502,
      error: overrides.bloodError ?? (bloodOk ? null : "Blood error"),
      bloodSource: overrides.bloodSource !== undefined ? overrides.bloodSource : "blood-svm",
      bloodRpcCalls: overrides.bloodRpcCalls !== undefined ? overrides.bloodRpcCalls : 0,
      serverLatencyMs: 2,
      summary: bloodOk ? "ok" : null,
    },
    competitor: {
      ok: compOk,
      ms: compMs,
      httpStatus: overrides.compStatus !== undefined ? overrides.compStatus : compOk ? 200 : 429,
      error: overrides.compError ?? (compOk ? null : "429 Rate Limited"),
      summary: compOk ? "ok" : null,
    },
    speedup,
  };
}

/**
 * Strips JavaScript/TypeScript `//` and `/* ... *\/` comments while preserving string and template literals
 * so static regression guards inspect live code without false positives from comments or URLs.
 */
function stripCommentsPreserveStrings(source: string): string {
  let out = "";
  let i = 0;
  const len = source.length;

  while (i < len) {
    const ch = source[i];
    const next = source[i + 1];

    if (ch === "/" && next === "/") {
      i += 2;
      while (i < len && source[i] !== "\n") i++;
      continue;
    }

    if (ch === "/" && next === "*") {
      i += 2;
      while (i + 1 < len && !(source[i] === "*" && source[i + 1] === "/")) {
        if (source[i] === "\n") out += "\n";
        i++;
      }
      i += 2;
      continue;
    }

    if (ch === '"' || ch === "'" || ch === "`") {
      const quote = ch;
      out += ch;
      i++;
      while (i < len) {
        const c = source[i];
        out += c;
        if (c === "\\" && i + 1 < len) {
          out += source[i + 1];
          i += 2;
          continue;
        }
        i++;
        if (c === quote) break;
      }
      continue;
    }

    out += ch;
    i++;
  }

  return out;
}

/** Finds direct legacy `rpc("method", ...)` or `rpc<T>("method", ...)` calls in comment-stripped source. */
function findDirectRpcCalls(source: string): string[] {
  const code = stripCommentsPreserveStrings(source);
  const found: string[] = [];
  const identRe = /\brpc\b/g;

  let match: RegExpExecArray | null;
  while ((match = identRe.exec(code)) !== null) {
    let prev = match.index - 1;
    while (prev >= 0 && /\s/.test(code[prev])) prev--;
    if (prev >= 0 && code[prev] === ".") continue;

    let pos = match.index + 3;
    while (pos < code.length && /\s/.test(code[pos])) pos++;

    if (code[pos] === "<") {
      let depth = 0;
      while (pos < code.length) {
        const ch = code[pos];
        if (ch === '"' || ch === "'" || ch === "`") {
          const quote = ch;
          pos++;
          while (pos < code.length) {
            if (code[pos] === "\\") {
              pos += 2;
              continue;
            }
            if (code[pos++] === quote) break;
          }
          continue;
        }
        if (ch === "=" && code[pos + 1] === ">") {
          pos += 2;
          continue;
        }
        if (ch === "<") depth++;
        else if (ch === ">") {
          depth--;
          if (depth === 0) {
            pos++;
            break;
          }
        }
        pos++;
      }
      while (pos < code.length && /\s/.test(code[pos])) pos++;
    }

    if (code[pos] !== "(") continue;
    pos++;
    while (pos < code.length && /\s/.test(code[pos])) pos++;

    const quote = code[pos];
    if (quote !== '"' && quote !== "'" && quote !== "`") continue;
    pos++;
    const start = pos;
    while (pos < code.length && code[pos] !== quote) {
      if (code[pos] === "\\") pos++;
      pos++;
    }
    if (pos < code.length && code[pos] === quote) {
      found.push(code.slice(start, pos));
    }
  }

  return found;
}

/** Extracts a brace-balanced function body starting at the opening `{` after `anchorIndex`. */
function extractBlockFrom(code: string, anchorIndex: number): string {
  const openIdx = code.indexOf("{", anchorIndex);
  assert.notEqual(openIdx, -1, "Expected opening brace for function block");
  let depth = 0;
  for (let i = openIdx; i < code.length; i++) {
    const ch = code[i];
    if (ch === '"' || ch === "'" || ch === "`") {
      const quote = ch;
      i++;
      while (i < code.length) {
        if (code[i] === "\\") {
          i += 2;
          continue;
        }
        if (code[i] === quote) break;
        i++;
      }
      continue;
    }
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return code.slice(openIdx, i + 1);
    }
  }
  return code.slice(openIdx);
}

// ---------------------------------------------------------------------------
// 1. Live RPC Benchmark Engine (`web/src/lib/rpc-benchmark.ts`)
// ---------------------------------------------------------------------------

test("BENCHMARK_CASES defines 6 distinct mainnet methods matching locked contract", () => {
  assert.equal(BENCHMARK_CASES.length, 6);

  const ids = BENCHMARK_CASES.map((c) => c.id);
  const methods = BENCHMARK_CASES.map((c) => c.method);
  assert.equal(new Set(ids).size, 6, "Benchmark case IDs must be distinct");
  assert.equal(new Set(methods).size, 6, "Benchmark case methods must be distinct");

  const expectedMethods = [
    "getSlot",
    "getLatestBlockhash",
    "getBalance",
    "getTokenAccountsByOwner",
    "getPriorityFeeEstimate",
    "getAccountInfo",
  ];
  for (const method of expectedMethods) {
    assert.ok(methods.includes(method), `BENCHMARK_CASES must include ${method}`);
  }

  for (const item of BENCHMARK_CASES) {
    assert.ok(item.label.trim().length > 0, `Case ${item.id} must have a non-empty label`);
    assert.ok(item.detail.trim().length > 0, `Case ${item.id} must have a non-empty detail`);
    assert.ok(Array.isArray(item.bloodParams), `Case ${item.id} must provide array bloodParams`);
  }

  // Built-in competitor presets must pass URL validation
  assert.equal(validateCustomRpcUrl(COMPETITOR_PRESETS.publicnode.url).ok, true);
  assert.equal(validateCustomRpcUrl(COMPETITOR_PRESETS.solana.url).ok, true);
});

test("validateCustomRpcUrl accepts public HTTPS RPC URLs and blocks unsafe schemes, private hosts, credentials, and long inputs", () => {
  const valid = validateCustomRpcUrl("https://rpc.example.com/v1");
  assert.equal(valid.ok, true);
  if (valid.ok) assert.equal(valid.url, "https://rpc.example.com/v1");

  const validTrimmed = validateCustomRpcUrl("  https://rpc.example.com:8443/v1  ");
  assert.equal(validTrimmed.ok, true);
  if (validTrimmed.ok) assert.equal(validTrimmed.url, "https://rpc.example.com:8443/v1");

  const rejectedCases: Array<{ label: string; input: string }> = [
    { label: "plain HTTP", input: "http://rpc.example.com/v1" },
    { label: "javascript scheme", input: "javascript:alert(1)" },
    { label: "localhost with port", input: "https://localhost:8899" },
    { label: "subdomain localhost", input: "https://rpc.localhost/v1" },
    { label: "mDNS .local host", input: "https://solana.local/v1" },
    { label: "IPv4 loopback", input: "https://127.0.0.1" },
    { label: "IPv4 loopback with port", input: "https://127.0.0.1:8899" },
    { label: "RFC1918 10/8", input: "https://10.0.0.1" },
    { label: "RFC1918 172.16/12", input: "https://172.16.0.1" },
    { label: "RFC1918 192.168/16", input: "https://192.168.1.1" },
    { label: "link-local / cloud metadata", input: "https://169.254.169.254" },
    { label: "IPv6 literal", input: "https://[::1]/" },
    { label: "embedded credentials", input: "https://user:pass@rpc.example.com" },
    { label: "empty string", input: "" },
    { label: "whitespace only", input: "   \t\n  " },
    { label: "interior whitespace", input: "https://rpc.example.com/v1 extra" },
    { label: "exceeds 260 characters", input: `https://rpc.example.com/${"a".repeat(250)}` },
  ];

  for (const { label, input } of rejectedCases) {
    const result = validateCustomRpcUrl(input);
    assert.equal(result.ok, false, `Expected validateCustomRpcUrl to reject ${label}: ${input}`);
    if (!result.ok) {
      assert.ok(result.reason.length > 0, `Rejected ${label} must include a human-readable reason`);
    }
  }
});

test("computeBenchmarkSummary accurately aggregates latency, successes, RPC calls, and speedup without divide-by-zero", () => {
  // 1. All 6 methods succeed on both sides
  const allOk: BenchmarkRowResult[] = [
    makeRow({ id: "getSlot", bloodMs: 10, compMs: 90, bloodRpcCalls: 0 }),
    makeRow({ id: "getLatestBlockhash", bloodMs: 12, compMs: 110, bloodRpcCalls: 0 }),
    makeRow({ id: "getBalance", bloodMs: 14, compMs: 120, bloodRpcCalls: 0 }),
    makeRow({ id: "getTokenAccountsByOwner", bloodMs: 16, compMs: 130, bloodRpcCalls: 0 }),
    makeRow({ id: "getPriorityFeeEstimate", bloodMs: 18, compMs: 140, bloodRpcCalls: 0 }),
    makeRow({ id: "getAccountInfo", bloodMs: 20, compMs: 160, bloodRpcCalls: 0 }),
  ];

  const summary = computeBenchmarkSummary(allOk);
  assert.deepEqual(summary, {
    bloodAvgMs: 15,
    competitorAvgMs: 125,
    bloodSuccesses: 6,
    competitorSuccesses: 6,
    bloodTotalExternalRpcCalls: 0,
    avgSpeedup: 8.3,
  });

  // 2. Partial competitor 429 rate-limit failures: only successful competitor rows count in avg
  const partial429: BenchmarkRowResult[] = [
    makeRow({ id: "getSlot", bloodMs: 10, compOk: true, compMs: 100, bloodRpcCalls: 0 }),
    makeRow({ id: "getLatestBlockhash", bloodMs: 20, compOk: true, compMs: 200, bloodRpcCalls: 0 }),
    makeRow({ id: "getBalance", bloodMs: 15, compOk: false, compMs: 900, compStatus: 429, bloodRpcCalls: 0 }),
    makeRow({ id: "getTokenAccountsByOwner", bloodMs: 15, compOk: false, compMs: 800, compStatus: 429, bloodRpcCalls: 1 }),
  ];
  const partialSummary = computeBenchmarkSummary(partial429);
  assert.equal(partialSummary.bloodAvgMs, 15);
  assert.equal(partialSummary.competitorAvgMs, 150);
  assert.equal(partialSummary.bloodSuccesses, 4);
  assert.equal(partialSummary.competitorSuccesses, 2);
  assert.equal(partialSummary.bloodTotalExternalRpcCalls, 1);
  assert.equal(partialSummary.avgSpeedup, 10);

  // 3. All competitor calls fail with 429 (0 successes) -> no NaN or divide-by-zero
  const allComp429: BenchmarkRowResult[] = [
    makeRow({ id: "getSlot", bloodMs: 11, compOk: false, compMs: 40, compStatus: 429, bloodRpcCalls: 0 }),
    makeRow({ id: "getBalance", bloodMs: 13, compOk: false, compMs: 45, compStatus: 429, bloodRpcCalls: 0 }),
  ];
  const compDown = computeBenchmarkSummary(allComp429);
  assert.equal(compDown.bloodAvgMs, 12);
  assert.equal(compDown.competitorAvgMs, null);
  assert.equal(compDown.bloodSuccesses, 2);
  assert.equal(compDown.competitorSuccesses, 0);
  assert.equal(compDown.bloodTotalExternalRpcCalls, 0);
  assert.equal(compDown.avgSpeedup, null);

  // 4. All Blood calls fail, zero-ms Blood edge case, and empty rows -> never NaN/Infinity
  const bloodZero = computeBenchmarkSummary([makeRow({ bloodMs: 0, compMs: 80 })]);
  assert.equal(bloodZero.bloodAvgMs, 0);
  assert.equal(bloodZero.avgSpeedup, null);

  const bloodDown = computeBenchmarkSummary([makeRow({ bloodOk: false, bloodMs: 50, compOk: true, compMs: 80 })]);
  assert.equal(bloodDown.bloodAvgMs, null);
  assert.equal(bloodDown.bloodSuccesses, 0);
  assert.equal(bloodDown.avgSpeedup, null);

  const emptySummary = computeBenchmarkSummary([]);
  assert.deepEqual(emptySummary, {
    bloodAvgMs: null,
    competitorAvgMs: null,
    bloodSuccesses: 0,
    competitorSuccesses: 0,
    bloodTotalExternalRpcCalls: 0,
    avgSpeedup: null,
  });
});

test("formatBenchmarkProof formats methods, 0 RPC, speedup, bloodclient.app/rpc, zero emojis, and strips secrets", () => {
  const rows: BenchmarkRowResult[] = [
    makeRow({ id: "getSlot", bloodMs: 10, compMs: 120, bloodSource: "blood-node", bloodRpcCalls: 0 }),
    makeRow({ id: "getLatestBlockhash", bloodMs: 11, compMs: 132, bloodSource: "blood-node", bloodRpcCalls: 0 }),
    makeRow({ id: "getBalance", bloodMs: 14, compMs: 196, bloodSource: "blood-state", bloodRpcCalls: 0 }),
    makeRow({
      id: "getTokenAccountsByOwner",
      bloodMs: 18,
      compOk: false,
      compMs: 310,
      compError: "HTTP 403 at https://secret-node.example.com/rpc?api-key=LEAKED_ERR_SECRET_777",
      bloodSource: "blood-state",
      bloodRpcCalls: 0,
    }),
    makeRow({ id: "getPriorityFeeEstimate", bloodMs: 9, compMs: 135, bloodSource: "blood-svm", bloodRpcCalls: 0 }),
    makeRow({ id: "getAccountInfo", bloodMs: 12, compMs: 144, bloodSource: "blood-state", bloodRpcCalls: 0 }),
  ];

  const proof = formatBenchmarkProof(
    rows,
    "https://mainnet.helius-rpc.com/v1?api-key=SUPER_SECRET_KEY_12345",
  );

  for (const method of [
    "getSlot",
    "getLatestBlockhash",
    "getBalance",
    "getTokenAccountsByOwner",
    "getPriorityFeeEstimate",
    "getAccountInfo",
  ]) {
    assert.ok(proof.includes(method), `Proof must include method ${method}`);
  }

  assert.ok(proof.includes("0 RPC"), "Proof must report 0 RPC");
  assert.ok(proof.includes("Avg speedup:"), "Proof must include aggregate speedup");
  assert.match(proof, /\[\d+(\.\d+)?x\]/, "Proof must include per-row speedup multiplier");
  assert.ok(proof.includes("bloodclient.app/rpc"), "Proof must include bloodclient.app/rpc");

  // Zero emojis anywhere in proof text
  assert.doesNotMatch(proof, /\p{Extended_Pictographic}/u, "Proof must contain zero emojis");
  assert.doesNotMatch(proof, /[\u2600-\u27BF]/u, "Proof must contain zero dingbat/emoji symbols");

  // Never leaks API keys, query strings, or secrets from competitor label or error messages
  assert.ok(!proof.includes("SUPER_SECRET_KEY_12345"), "Proof must never leak competitor URL api-key");
  assert.ok(!proof.includes("LEAKED_ERR_SECRET_777"), "Proof must never leak error message api-key");
  assert.ok(proof.includes("mainnet.helius-rpc.com"), "URL label should safely collapse to hostname");

  // Plain-text label with embedded secret key=value also gets redacted
  const redactedLabelProof = formatBenchmarkProof(rows, "Custom RPC api-key=PLAINTEXT_TOKEN_999");
  assert.ok(!redactedLabelProof.includes("PLAINTEXT_TOKEN_999"), "Proof must redact inline api-key tokens");

  // Empty benchmark rows still format cleanly
  const emptyProof = formatBenchmarkProof([], "PublicNode RPC");
  assert.ok(emptyProof.includes("bloodclient.app/rpc"));
  assert.doesNotMatch(emptyProof, /\p{Extended_Pictographic}/u);
});

test("runRpcBenchmark runs all 6 cases, parses Blood headers, and handles competitor 429 cleanly", async () => {
  const originalFetch = globalThis.fetch;
  const seenRows: number[] = [];

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const body = JSON.parse(String(init?.body ?? "{}")) as { id: number; method: string };

    if (url === "https://rpc.bloodclient.app" || url === "/api/rpc") {
      const resultByMethod: Record<string, unknown> = {
        getSlot: 350_000_000,
        getLatestBlockhash: { value: { blockhash: "EkSnNWid2cvwEVnVx9aBqawnmiCNiDgp3gUdkDPTKN1N" } },
        getBalance: { value: 2_500_000_000 },
        getTokenAccountsByOwner: { value: [{ pubkey: "1" }, { pubkey: "2" }] },
        getPriorityFeeEstimate: { priorityFeeLevels: { medium: 12_500 } },
        getAccountInfo: { value: { space: 82, lamports: 1_461_600 } },
      };
      return new Response(
        JSON.stringify({ jsonrpc: "2.0", id: body.id, result: resultByMethod[body.method] }),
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

    if (body.method === "getTokenAccountsByOwner") {
      return new Response("Too Many Requests", { status: 429 });
    }

    return new Response(
      JSON.stringify({
        jsonrpc: "2.0",
        id: body.id,
        result: body.method === "getSlot" ? 350_000_000 : { value: 100 },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;

  try {
    const rows = await runRpcBenchmark({
      competitorUrl: "https://rpc.example.com/v1",
      onRow: (_row, index) => seenRows.push(index),
    });

    assert.equal(rows.length, 6);
    assert.deepEqual(seenRows, [0, 1, 2, 3, 4, 5]);
    assert.ok(rows.every((r) => r.blood.ok && r.blood.bloodRpcCalls === 0 && r.blood.bloodSource === "blood-state"));

    const tokenRow = rows.find((r) => r.method === "getTokenAccountsByOwner")!;
    assert.equal(tokenRow.competitor.ok, false);
    assert.equal(tokenRow.competitor.httpStatus, 429);
    assert.equal(tokenRow.speedup, null);

    const summary = computeBenchmarkSummary(rows);
    assert.equal(summary.bloodSuccesses, 6);
    assert.equal(summary.competitorSuccesses, 5);
    assert.equal(summary.bloodTotalExternalRpcCalls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// ---------------------------------------------------------------------------
// 2. Candle Series Merge (`web/src/lib/candles.ts`)
// ---------------------------------------------------------------------------

test("mergeCandleSeries sorts ascending by time, prefers newer Blood SVM candles on overlap, and handles empty arrays", () => {
  const older: Candle[] = [
    { time: 1_700_000_180, open: 10, high: 12, low: 9, close: 11, volume: 100 },
    { time: 1_700_000_060, open: 8, high: 9, low: 7, close: 8.5, volume: 50 },
    { time: 1_700_000_120, open: 8.5, high: 10, low: 8, close: 9.5, volume: 80 },
  ];

  const newer: Candle[] = [
    { time: 1_700_000_240, open: 11.5, high: 14, low: 11, close: 13.5, volume: 320 },
    // Overlapping timestamp (180): newer Blood SVM candle must overwrite older backfill
    { time: 1_700_000_180, open: 10.2, high: 13, low: 9.8, close: 12.4, volume: 250 },
  ];

  const olderSnap = structuredClone(older);
  const newerSnap = structuredClone(newer);

  const merged = mergeCandleSeries(older, newer);

  // Inputs must not be mutated
  assert.deepEqual(older, olderSnap);
  assert.deepEqual(newer, newerSnap);

  // Strictly ascending and deduplicated
  assert.deepEqual(
    merged.map((c) => c.time),
    [1_700_000_060, 1_700_000_120, 1_700_000_180, 1_700_000_240],
  );

  // Overlapping candle at 180 uses newer (Blood SVM) values
  assert.deepEqual(merged[2], {
    time: 1_700_000_180,
    open: 10.2,
    high: 13,
    low: 9.8,
    close: 12.4,
    volume: 250,
  });

  // Empty array handling
  assert.deepEqual(mergeCandleSeries([], []), []);
  assert.deepEqual(
    mergeCandleSeries(older, []).map((c) => c.time),
    [1_700_000_060, 1_700_000_120, 1_700_000_180],
  );
  assert.deepEqual(
    mergeCandleSeries([], newer).map((c) => c.time),
    [1_700_000_180, 1_700_000_240],
  );
});

// ---------------------------------------------------------------------------
// 3. Automated Zero-Jupiter & Zero-Legacy-RPC Regression Guards
// ---------------------------------------------------------------------------

test("Zero-Jupiter Regression Guard: tokens.ts never calls lite-api.jup.ag directly and routes search via /api/tokens/search", () => {
  const source = readFileSync(resolve(WEB_ROOT, "src/lib/tokens.ts"), "utf8");
  const code = stripCommentsPreserveStrings(source);

  assert.ok(
    !source.includes("lite-api.jup.ag"),
    "web/src/lib/tokens.ts must not reference lite-api.jup.ag directly",
  );
  assert.ok(
    code.includes("/api/tokens/search"),
    "web/src/lib/tokens.ts must route browser token search through /api/tokens/search",
  );
});

test("Zero-Jupiter Regression Guard: market.ts queries ourCoins(`find/`) before any coins(\"search\") fallback (not unconditionally in Promise.all)", () => {
  const source = readFileSync(resolve(WEB_ROOT, "src/lib/market.ts"), "utf8");
  const code = stripCommentsPreserveStrings(source);

  const searchFnIdx = code.indexOf("async function search(");
  assert.notEqual(searchFnIdx, -1, "web/src/lib/market.ts must define async function search(...)");
  const searchBody = extractBlockFrom(code, searchFnIdx);

  const oursFindIdx = searchBody.indexOf("ourCoins(`find/");
  assert.notEqual(oursFindIdx, -1, "market.ts search() must query ourCoins(`find/...`)");

  // Must NOT run ourCoins(`find/`) and coins("search") unconditionally together in Promise.all
  const promiseAllMatches = searchBody.match(/Promise\.all\s*\([\s\S]*?\)/g) ?? [];
  for (const call of promiseAllMatches) {
    assert.ok(
      !(call.includes("ourCoins(`find/") && call.includes('coins("search"')),
      "market.ts search() must not run ourCoins(`find/`) and coins(\"search\") unconditionally in Promise.all",
    );
  }

  // Any fallback coins("search") must appear strictly after ourCoins(`find/`)
  const jupSearchIdx = searchBody.indexOf('coins("search"');
  if (jupSearchIdx !== -1) {
    assert.ok(
      oursFindIdx < jupSearchIdx,
      'market.ts search() must query ourCoins(`find/`) before falling back to coins("search")',
    );
  }
});

test("Zero-Jupiter Regression Guard: chart/follow.ts uses fromOurs for live refreshes on non-whole Blood coins and imports mergeCandleSeries", () => {
  const source = readFileSync(resolve(WEB_ROOT, "src/components/market/chart/follow.ts"), "utf8");
  const code = stripCommentsPreserveStrings(source);

  // Must import mergeCandleSeries from @/lib/candles
  assert.match(
    code,
    /import\s*\{[^}]*\bmergeCandleSeries\b[^}]*\}\s*from\s*["']@\/lib\/candles["']/s,
    "follow.ts must import mergeCandleSeries from @/lib/candles",
  );
  assert.ok(
    code.includes("mergeCandleSeries("),
    "follow.ts must invoke mergeCandleSeries when stitching backfill with Blood SVM candles",
  );

  // Must handle non-whole Blood-tracked coins (own && !own.whole)
  assert.match(
    code,
    /!own\.whole/,
    "follow.ts must explicitly handle non-whole Blood-tracked coins without discarding Blood candles",
  );

  // Live refresh must call fromOurs via blood-live tracking (not restricted solely to known.ours)
  const refreshIdx = code.indexOf("const refresh =");
  assert.notEqual(refreshIdx, -1, "follow.ts must define refresh()");
  const refreshBody = extractBlockFrom(code, refreshIdx);
  assert.ok(
    refreshBody.includes("fromOurs("),
    "follow.ts refresh() must call fromOurs() for live candle updates",
  );
  assert.ok(
    refreshBody.includes("isBloodLive(") || refreshBody.includes("bloodLive"),
    "follow.ts refresh() must use Blood SVM live tracking even on non-whole Blood-tracked coins",
  );
});

test("Zero-Legacy-RPC & Blood-First Guard: token-facts.ts never calls legacy rpc(\"getMultipleAccounts\") and checks Blood before Jupiter", () => {
  const source = readFileSync(resolve(WEB_ROOT, "src/lib/token-facts.ts"), "utf8");
  const code = stripCommentsPreserveStrings(source);

  // Never calls legacy direct rpc("getMultipleAccounts")
  const directCalls = findDirectRpcCalls(source);
  assert.ok(
    !directCalls.includes("getMultipleAccounts"),
    'web/src/lib/token-facts.ts must never call legacy rpc("getMultipleAccounts")',
  );
  assert.ok(
    code.includes("bloodGetMultipleAccounts("),
    "web/src/lib/token-facts.ts must use bloodGetMultipleAccounts",
  );

  // Verifies Blood-First ordering inside facts(): curated core + Blood SVM /market/of/ + DAS + Blood State NVMe + aboutOf BEFORE Jupiter fetch
  const factsIdx = code.indexOf("export async function facts(");
  assert.notEqual(factsIdx, -1, "token-facts.ts must export facts()");
  const factsBody = extractBlockFrom(code, factsIdx);

  const marketOfIdx = factsBody.indexOf("/market/of/");
  const dasIdx = factsBody.indexOf("hydrateMintsViaSvmDas(");
  const chainIdx = factsBody.indexOf("fromChain(");
  const aboutIdx = factsBody.indexOf("aboutOf(");
  const jupFetchIdx = factsBody.indexOf("fetch(SEARCH");

  assert.notEqual(marketOfIdx, -1, "token-facts.ts must query Blood /market/of/");
  assert.notEqual(dasIdx, -1, "token-facts.ts must query Blood SVM Token DAS via hydrateMintsViaSvmDas");
  assert.notEqual(chainIdx, -1, "token-facts.ts must query Blood State NVMe via fromChain");
  assert.notEqual(aboutIdx, -1, "token-facts.ts must resolve metadata via aboutOf");

  if (jupFetchIdx !== -1) {
    assert.ok(marketOfIdx < jupFetchIdx, "Blood /market/of/ must run before Jupiter fallback");
    assert.ok(dasIdx < jupFetchIdx, "Blood SVM Token DAS must run before Jupiter fallback");
    assert.ok(chainIdx < jupFetchIdx, "Blood State NVMe (fromChain) must run before Jupiter fallback");
    assert.ok(aboutIdx < jupFetchIdx, "aboutOf metadata must run before Jupiter fallback");
  }

  // Curated core Solana tokens (SOL, USDC, USDT)
  assert.ok(code.includes("SOL_MINT"), "token-facts.ts must handle SOL_MINT");
  assert.ok(code.includes("USDC_MINT"), "token-facts.ts must handle USDC_MINT");
  assert.ok(
    code.includes("Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB"),
    "token-facts.ts must include curated USDT mint",
  );
});
