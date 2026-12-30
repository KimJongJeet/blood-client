import assert from "node:assert/strict";
import { test } from "node:test";
import * as web3 from "@solana/web3.js";
import { PublicKey } from "@solana/web3.js";
import { measureOrder, watchSignatureViaWs } from "../src/lib/carry.ts";
import { atNode } from "../src/lib/door.ts";
import { follow, inWords, type Journey } from "../src/lib/journey.ts";
import {
  clampPriorityFee,
  DEFAULT_PRIORITY_FEE_UL,
  formatFeeCompact,
  formatFeeSol,
  MAX_PRIORITY_FEE_UL,
  microLamportsToSol,
  MIN_PRIORITY_FEE_UL,
  parsePriorityFeeOracle,
  parseStoredPriorityFeeTier,
  PRIORITY_FEE_KEY,
  PRIORITY_FEE_TIERS,
  type PriorityFeeTier,
  resolveAllTierMicroLamports,
  resolveTierMicroLamports,
  sanitizePriorityTier,
} from "../src/lib/priority-fee-read.ts";
import { buildWsSubscribe, DEFAULT_WS_URL, LOCAL_WS_URL } from "../src/lib/stream-read.ts";

const SLOT = 486_871_228;
const SIG = "5VERv8NMvzbJMEkV8xnrLkEaWRtSz9CosKDYjCJjBRnbJLgp8uirBgmQpjKhoR4tjF3ZpRzrFmBV6UjKdiSZkQUW";
const USER = new PublicKey(Uint8Array.from({ length: 32 }, (_, i) => i + 7));

test("priority fee constants match pinned contract", () => {
  assert.equal(MIN_PRIORITY_FEE_UL, 1_000);
  assert.equal(MAX_PRIORITY_FEE_UL, 15_000_000);
  assert.equal(DEFAULT_PRIORITY_FEE_UL, 100_000);
  assert.equal(PRIORITY_FEE_KEY, "blood.priorityFee.v1");
  assert.deepEqual([...PRIORITY_FEE_TIERS], ["auto", "fast", "turbo", "ultra"]);
});

test("clampPriorityFee enforces strict [1_000, 15_000_000] bounds and safe fallbacks", () => {
  assert.equal(clampPriorityFee(1_000), 1_000);
  assert.equal(clampPriorityFee(250_000), 250_000);
  assert.equal(clampPriorityFee(15_000_000), 15_000_000);
  assert.equal(clampPriorityFee(125_400.6), 125_401);

  assert.equal(clampPriorityFee(0), MIN_PRIORITY_FEE_UL);
  assert.equal(clampPriorityFee(-500), MIN_PRIORITY_FEE_UL);
  assert.equal(clampPriorityFee(999), MIN_PRIORITY_FEE_UL);

  assert.equal(clampPriorityFee(15_000_001), MAX_PRIORITY_FEE_UL);
  assert.equal(clampPriorityFee(999_999_999), MAX_PRIORITY_FEE_UL);

  assert.equal(clampPriorityFee(Number.NaN), DEFAULT_PRIORITY_FEE_UL);
  assert.equal(clampPriorityFee(Number.POSITIVE_INFINITY), DEFAULT_PRIORITY_FEE_UL);
  assert.equal(clampPriorityFee(Number.NEGATIVE_INFINITY), DEFAULT_PRIORITY_FEE_UL);
  assert.equal(clampPriorityFee(undefined), DEFAULT_PRIORITY_FEE_UL);
  assert.equal(clampPriorityFee(null), DEFAULT_PRIORITY_FEE_UL);
  assert.equal(clampPriorityFee("200000"), DEFAULT_PRIORITY_FEE_UL);
  assert.equal(clampPriorityFee(undefined, 50_000), 50_000);
  assert.equal(clampPriorityFee(undefined, 50), MIN_PRIORITY_FEE_UL);
});

test("sanitizePriorityTier and parseStoredPriorityFeeTier handle valid, messy, and corrupt inputs", () => {
  assert.equal(sanitizePriorityTier("auto"), "auto");
  assert.equal(sanitizePriorityTier("FAST"), "fast");
  assert.equal(sanitizePriorityTier("  Turbo "), "turbo");
  assert.equal(sanitizePriorityTier("ultra"), "ultra");
  assert.equal(sanitizePriorityTier("instant"), "auto");
  assert.equal(sanitizePriorityTier(""), "auto");
  assert.equal(sanitizePriorityTier(null), "auto");
  assert.equal(sanitizePriorityTier(42), "auto");

  assert.equal(parseStoredPriorityFeeTier("turbo"), "turbo");
  assert.equal(parseStoredPriorityFeeTier('{"tier":"ultra"}'), "ultra");
  assert.equal(parseStoredPriorityFeeTier('{"tier":"FAST"}'), "fast");
  assert.equal(parseStoredPriorityFeeTier("{broken-json"), "auto");
  assert.equal(parseStoredPriorityFeeTier('{"tier":"bogus"}'), "auto");
  assert.equal(parseStoredPriorityFeeTier(null), "auto");
  assert.equal(parseStoredPriorityFeeTier(""), "auto");
});

test("resolveTierMicroLamports enforces quiet-slot floors, live percentiles, spikes caps, and null fallbacks", () => {
  // Quiet mainnet slot (0 reported by oracle): floors guarantee fast landing.
  const quiet = { fast: 0, turbo: 0, ultra: 0 };
  assert.equal(resolveTierMicroLamports("auto", quiet), 25_000);
  assert.equal(resolveTierMicroLamports("fast", quiet), 50_000);
  assert.equal(resolveTierMicroLamports("turbo", quiet), 150_000);
  assert.equal(resolveTierMicroLamports("ultra", quiet), 500_000);

  // Typical mainnet slot: auto tracks p75 above 25k, fast enforces 50k floor, turbo/ultra track p90/p99.
  const typical = { fast: 38_000, turbo: 240_000, ultra: 1_250_000 };
  assert.equal(resolveTierMicroLamports("auto", typical), 38_000);
  assert.equal(resolveTierMicroLamports("fast", typical), 50_000);
  assert.equal(resolveTierMicroLamports("turbo", typical), 240_000);
  assert.equal(resolveTierMicroLamports("ultra", typical), 1_250_000);

  // Congested spam spike: per-tier caps prevent accidental fee drains.
  const spike = { fast: 20_000_000, turbo: 20_000_000, ultra: 25_000_000 };
  assert.equal(resolveTierMicroLamports("auto", spike), 5_000_000);
  assert.equal(resolveTierMicroLamports("fast", spike), 8_000_000);
  assert.equal(resolveTierMicroLamports("turbo", spike), 12_000_000);
  assert.equal(resolveTierMicroLamports("ultra", spike), 15_000_000);

  // Missing oracle falls back cleanly without breaking monotonic ordering.
  const offline = resolveAllTierMicroLamports(null);
  assert.equal(offline.auto, DEFAULT_PRIORITY_FEE_UL);
  assert.equal(offline.fast, DEFAULT_PRIORITY_FEE_UL);
  assert.equal(offline.turbo, 150_000);
  assert.equal(offline.ultra, 500_000);
  assert.ok(offline.auto <= offline.fast && offline.fast <= offline.turbo && offline.turbo <= offline.ultra);

  // Unknown tier cast falls back to auto.
  assert.equal(resolveTierMicroLamports("bogus" as PriorityFeeTier, typical), 38_000);
});

test("microLamportsToSol, formatFeeCompact, and formatFeeSol compute exact values", () => {
  assert.equal(microLamportsToSol(100_000), 0.00002);
  assert.equal(microLamportsToSol(100_000, 400_000), 0.00004);
  assert.equal(microLamportsToSol(1_000_000, 200_000), 0.0002);
  assert.equal(microLamportsToSol(15_000_000, 200_000), 0.003);
  assert.equal(microLamportsToSol(0), 0);
  assert.equal(microLamportsToSol(-50_000), 0);
  assert.equal(microLamportsToSol(Number.NaN), 0);

  assert.equal(formatFeeCompact(0), "0");
  assert.equal(formatFeeCompact(-10), "0");
  assert.equal(formatFeeCompact(500), "500");
  assert.equal(formatFeeCompact(1_000), "1k");
  assert.equal(formatFeeCompact(2_400), "2.4k");
  assert.equal(formatFeeCompact(25_000), "25k");
  assert.equal(formatFeeCompact(150_000), "150k");
  assert.equal(formatFeeCompact(999_600), "1M");
  assert.equal(formatFeeCompact(1_200_000), "1.2M");
  assert.equal(formatFeeCompact(15_000_000), "15M");

  assert.equal(formatFeeSol(100_000), "0.00002 SOL");
  assert.equal(formatFeeSol(15_000_000), "0.003 SOL");
  assert.equal(formatFeeSol(0), "0 SOL");
});

test("parsePriorityFeeOracle normalizes /api/fees FeesOracleResponse and rejects malformed payloads", () => {
  const apiFeesPayload = {
    at: 1798519000,
    slot: SLOT,
    account: null,
    window: 20,
    samples: 1420,
    source: "blood-svm",
    tiers: {
      min: { microLamportsPerCu: 0, solPer200kCu: 0 },
      economy: { microLamportsPerCu: 1_000, solPer200kCu: 0.0000002 },
      standard: { microLamportsPerCu: 12_000, solPer200kCu: 0.0000024 },
      fast: { microLamportsPerCu: 64_000, solPer200kCu: 0.0000128 },
      turbo: { microLamportsPerCu: 310_000, solPer200kCu: 0.000062 },
      ultra: { microLamportsPerCu: 1_400_000, solPer200kCu: 0.00028 },
      max: { microLamportsPerCu: 8_000_000, solPer200kCu: 0.0016 },
    },
    recent: [],
  };

  const parsed = parsePriorityFeeOracle(apiFeesPayload);
  assert.ok(parsed);
  assert.equal(parsed.slot, SLOT);
  assert.equal(parsed.at, 1798519000_000);
  assert.equal(parsed.source, "blood-svm");
  assert.equal(parsed.fast, 64_000);
  assert.equal(parsed.turbo, 310_000);
  assert.equal(parsed.ultra, 1_400_000);
  assert.equal(resolveTierMicroLamports("auto", parsed), 64_000);
  assert.equal(resolveTierMicroLamports("turbo", parsed), 310_000);

  // Raw numeric SVM tiers are also supported.
  const rawNumeric = parsePriorityFeeOracle({
    slot: SLOT + 1,
    source: "rpc-fallback",
    tiers: { standard: 15_000, fast: 45_000, turbo: 180_000, ultra: 600_000 },
  });
  assert.ok(rawNumeric);
  assert.equal(rawNumeric.source, "rpc-fallback");
  assert.equal(rawNumeric.fast, 45_000);

  // Error or empty payloads return null.
  assert.equal(parsePriorityFeeOracle({ error: "Priority fee oracle is temporarily unavailable." }), null);
  assert.equal(parsePriorityFeeOracle({}), null);
  assert.equal(parsePriorityFeeOracle(null), null);
  assert.equal(parsePriorityFeeOracle([]), null);
});

test("measureOrder keeps exact same 9-byte SetComputeUnitPrice size across all priority fees", () => {
  const order = {
    instructions: [
      web3.SystemProgram.transfer({
        fromPubkey: USER,
        toPubkey: PublicKey.unique(),
        lamports: 1_000,
      }),
    ],
  };

  const baseline = measureOrder(web3, USER, order);
  assert.equal(measureOrder(web3, USER, order, 1_000), baseline);
  assert.equal(measureOrder(web3, USER, order, 250_000), baseline);
  assert.equal(measureOrder(web3, USER, order, 15_000_000), baseline);
  assert.equal(measureOrder(web3, USER, order, 999_999_999), baseline);
  assert.equal(measureOrder(web3, USER, order, Number.NaN), baseline);
});

test("follow() wakes immediately on WS signatureNotification, takes it for no more than a block, and cleans up unwatch()", async () => {
  const told: Journey[] = [];
  let lookCalls = 0;
  let unwatchCalls = 0;
  let triggerLanded: ((slot: number) => void) | null = null;
  let landedFired = false;

  const startedAt = Date.now();
  const journey = await follow({
    give: async () => ({ signature: SIG, by: "node" }),
    look: async () => {
      lookCalls += 1;
      if (!landedFired) {
        return { status: "pending", node: { leaders: 1, over: false } };
      }
      return { status: "done", slot: SLOT, node: { leaders: 1, slot: SLOT, ms: 42, over: false } };
    },
    tell: (next) => told.push({ ...next }),
    watch: (sig, onLanded) => {
      assert.equal(sig, SIG);
      triggerLanded = onLanded;
      setTimeout(() => {
        landedFired = true;
        triggerLanded?.(SLOT);
      }, 30);
      return () => {
        unwatchCalls += 1;
      };
    },
  });

  const elapsed = Date.now() - startedAt;
  assert.equal(lookCalls, 2);
  assert.ok(elapsed < 390, `the message has to end the sleep of 400 ms, but it took ${elapsed} ms`);
  assert.equal(unwatchCalls, 1);
  assert.equal(journey.slot, SLOT);
  // Told at once, and as something that is still going on.
  const seen = told.find((item) => item.slot === SLOT);
  assert.ok(seen);
  assert.match(inWords(seen, "sending"), /In block 486,871,228, 0\.\d s after it was sent\. Waiting for the result\.$/);
});

test("follow() wakes immediately when WS notification arrives mid-look and cleans up unwatch() on failure", async () => {
  let lookCalls = 0;
  let unwatchCalls = 0;
  let triggerLanded: ((slot: number) => void) | null = null;

  const startedAt = Date.now();
  await assert.rejects(
    () =>
      follow({
        give: async () => ({ signature: SIG, by: "node" }),
        look: async () => {
          lookCalls += 1;
          if (lookCalls === 1) {
            // Simulate WS notification firing while the first HTTP look() is still in flight.
            await new Promise((resolve) => setTimeout(resolve, 25));
            triggerLanded?.(SLOT);
            return { status: "pending", node: { leaders: 1, over: false } };
          }
          return { status: "failed", error: "The price moved.", node: { leaders: 1, slot: SLOT, ms: 30, over: false } };
        },
        tell: () => {},
        watch: (_sig, onLanded) => {
          triggerLanded = onLanded;
          return () => {
            unwatchCalls += 1;
          };
        },
      }),
    /The price moved\./,
  );

  const elapsed = Date.now() - startedAt;
  assert.equal(lookCalls, 2);
  assert.ok(elapsed < 220, `expected immediate retry after in-flight WS landing, took ${elapsed}ms`);
  assert.equal(unwatchCalls, 1);
});

test("follow() ignores throwing watch() and unwatch() callbacks safely", async () => {
  const journey = await follow({
    give: async () => ({ signature: SIG, by: "node" }),
    look: async () => ({ status: "done", slot: SLOT, node: { leaders: 1, slot: SLOT, ms: 120, over: false } }),
    tell: () => {},
    watch: () => {
      throw new Error("WS blocked by firewall");
    },
  });
  assert.equal(journey.slot, SLOT);

  const journey2 = await follow({
    give: async () => ({ signature: SIG, by: "node" }),
    look: async () => ({ status: "done", slot: SLOT, node: { leaders: 1, slot: SLOT, ms: 120, over: false } }),
    tell: () => {},
    watch: () => () => {
      throw new Error("close failed");
    },
  });
  assert.equal(journey2.slot, SLOT);
});

test("inWords() says how far it is, and calls nothing confirmed that is only in a block", () => {
  const ours: Journey = { signature: SIG, helped: false, leaders: 1, slot: SLOT, ms: 612 };
  assert.equal(inWords(ours, "done"), "Our node sent it straight to the leader. In block 486,871,228, 0.6 s after it was sent.");
  assert.equal(inWords(ours, "sending"), "Our node sent it straight to the leader. In block 486,871,228, 0.6 s after it was sent. Waiting for the result.");
  assert.equal(inWords(ours, "unknown"), "It is in block 486,871,228, but nobody can say yet whether it went through.");
  assert.equal(inWords({ ...ours, slot: undefined, ms: undefined }, "unknown"), "Nobody has seen it in a block.");
  assert.equal(inWords({ ...ours, leaders: 0, ms: 250 }, "done"), "In block 486,871,228, 0.3 s after it was sent.");
  assert.equal(inWords({ ...ours, helped: true, leaders: 0, ms: undefined }, "done"), "An RPC server sent it this time. In block 486,871,228.");
});

test("watchSignatureViaWs subscribes, invokes onLanded on signatureNotification, and tears down cleanly", () => {
  const originalWebSocket = globalThis.WebSocket;
  const originalWindow = (globalThis as { window?: unknown }).window;

  class MockWebSocket {
    static instances: MockWebSocket[] = [];
    readonly url: string;
    readonly sent: string[] = [];
    closed = false;
    onopen: (() => void) | null = null;
    onmessage: ((event: { data: string }) => void) | null = null;
    onerror: (() => void) | null = null;
    onclose: (() => void) | null = null;

    constructor(url: string) {
      this.url = url;
      MockWebSocket.instances.push(this);
    }

    send(data: string) {
      this.sent.push(data);
    }

    close() {
      this.closed = true;
    }
  }

  try {
    (globalThis as { WebSocket: unknown }).WebSocket = MockWebSocket;
    delete (globalThis as { window?: unknown }).window;

    // 1. Remote mainnet URL + ack + mismatched sub ignored + matching notification triggers once + closes socket.
    const landed: number[] = [];
    const unwatch = watchSignatureViaWs(SIG, (slot) => landed.push(slot));
    assert.equal(MockWebSocket.instances.length, 1);
    const ws = MockWebSocket.instances[0];
    assert.equal(ws.url, atNode(DEFAULT_WS_URL));

    ws.onopen?.();
    assert.deepEqual(ws.sent, [buildWsSubscribe(1, "signatureSubscribe", [SIG])]);

    ws.onmessage?.({ data: JSON.stringify({ jsonrpc: "2.0", id: 1, result: 77 }) });
    // Notification for a different subscription id is ignored.
    ws.onmessage?.({
      data: JSON.stringify({
        jsonrpc: "2.0",
        method: "signatureNotification",
        params: { subscription: 99, result: { context: { slot: SLOT - 1 }, value: { err: null } } },
      }),
    });
    assert.deepEqual(landed, []);
    assert.equal(ws.closed, false);

    // Matching notification triggers onLanded once and tears down the socket.
    ws.onmessage?.({
      data: JSON.stringify({
        jsonrpc: "2.0",
        method: "signatureNotification",
        params: { subscription: 77, result: { context: { slot: SLOT }, value: { err: null } } },
      }),
    });
    assert.deepEqual(landed, [SLOT]);
    assert.equal(ws.closed, true);

    // Safe to call unwatch idempotently after auto-cleanup.
    unwatch();

    // 2. Localhost resolves to LOCAL_WS_URL and silently closes on error.
    (globalThis as { window?: unknown }).window = { location: { hostname: "localhost" } };
    const unwatchLocal = watchSignatureViaWs(SIG, () => {
      throw new Error("should not fire on ws error");
    });
    const localWs = MockWebSocket.instances[1];
    assert.equal(localWs.url, LOCAL_WS_URL);
    localWs.onerror?.();
    assert.equal(localWs.closed, true);
    unwatchLocal();
  } finally {
    (globalThis as { WebSocket: unknown }).WebSocket = originalWebSocket;
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = originalWindow;
    }
  }
});
