import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  ALL_STREAM_CHANNELS,
  buildWsSubscribe,
  DEFAULT_WS_URL,
  extractSnapshotSlot,
  extractStreamEvents,
  extractStreamFees,
  formatSseFrame,
  parseChannels,
  parseWsNotification,
  type StreamChannel,
} from "../src/lib/stream-read.ts";
import { MASK_KIND, ORIGIN } from "../src/lib/trade-origin.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = resolve(__dirname, "..");

const SIG_A = "5VERv8NMvzbJMEkV8xnrLkEaWRtSz9CosKDYjCJjBRnbJLgp8uirBgmQpjKhoR4tjF3ZpRzrFmBV6UjKdiSZkQUW";
const SIG_B = "4sGjMW1sUnHzSxGspuhpqLDx6wiyjNtZAMdL4VZHirAnRqrDCn4ZGs1oCAktWBgee5Z1z7Q2t7M6tE5wG4qT9n1a";
const SIG_C = "3mX9pL2vQ8rN5tY7wB4cK6jH1fD8sA2gP9eU3zM5xC7vN2bR4kW6qT8yF1hJ3dG5sL9pV2mN4cX6zB8rK1wQ7eA2";
const WALLET_A = "PLaT9j1G4fh8iKeeevYCtmSy6yt1ZTdRCmDgjd9QAeE";
const WALLET_B = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
const BINANCE_HOT = "5tzFkiKscXHK5ZXCGbXZxdw7gTjjD1mBwuoFbhUvuAi9";
const MINT_A = "SNKYX2Lf3g146FMDXri48Cqi9cWi3SStbno74Ndpump";
const LEADER_A = "7Np41oeYqPefeNQEHSv1UDhYrehxin3NStELsSKCT4K2";
const BLOCK_HASH = "EkSnNWid2cvwEVnVx9aBqawnmiCNiDgp3gUdkDPTKN1N";

test("DEFAULT_WS_URL defaults to wss://rpc.bloodclient.app/ws and honors NEXT_PUBLIC_WS_URL", () => {
  assert.equal(
    DEFAULT_WS_URL,
    process.env.NEXT_PUBLIC_WS_URL?.trim() || "wss://rpc.bloodclient.app/ws",
  );
  assert.doesNotMatch(DEFAULT_WS_URL, /fly\.dev/i);
  assert.doesNotMatch(DEFAULT_WS_URL, /node\.bloodclient\.app/i);
});

test("parseChannels defaults to all 5 channels when omitted or empty and ignores unknown tokens", () => {
  assert.deepEqual([...parseChannels(null)], [...ALL_STREAM_CHANNELS]);
  assert.deepEqual([...parseChannels("")], [...ALL_STREAM_CHANNELS]);
  assert.deepEqual([...parseChannels("   ")], [...ALL_STREAM_CHANNELS]);

  assert.deepEqual([...parseChannels("blocks,swaps")], ["blocks", "swaps"]);
  assert.deepEqual([...parseChannels(" SPOOFS , Fees , blocks , blocks ")], ["spoofs", "fees", "blocks"]);
  assert.deepEqual([...parseChannels("blocks,not-a-channel,fundings,__proto__")], ["blocks", "fundings"]);

  // Falls back safely to all 5 when every token is invalid.
  assert.deepEqual([...parseChannels("bogus,unknown")], [...ALL_STREAM_CHANNELS]);
});

test("extractStreamEvents normalizes /market/rpc/stream snapshots across all 5 channels and deduplicates deltas", () => {
  const snapshot = {
    slot: 487260100,
    at: 1798519000,
    sol: 60.15,
    accounts: 42180,
    funders: 78900,
    coins: 12000,
    fees: {
      economy: 1000,
      standard: 10000,
      fast: 50000,
      turbo: 250000,
      ultra: 1000000,
    },
    blocks: [
      {
        slot: 487260100,
        parent: 487260099,
        at: 1798519000,
        txCount: 1420,
        swaps: 48,
        maskedCount: 1,
        verifyMs: 4.2,
        hash: BLOCK_HASH,
      },
    ],
    swaps: [
      {
        sig: SIG_A,
        slot: 487260100,
        at: 1798519000,
        ok: true,
        kind: "buy",
        signer: WALLET_A,
        mint: MINT_A,
        symbol: "BLOOD",
        sol: 2.5,
        usd: 150.37,
        origin: ORIGIN.AXIOM,
        masked: ORIGIN.NONE,
        maskKind: MASK_KIND.NONE,
      },
    ],
    spoofs: [
      {
        sig: SIG_B,
        slot: 487260099,
        at: 1798518999,
        ok: true,
        kind: "sell",
        signer: WALLET_B,
        mint: MINT_A,
        symbol: "BLOOD",
        sol: 6.4,
        usd: 384.96,
        origin: ORIGIN.CUSTOM_BOT,
        masked: ORIGIN.PHOTON,
        maskKind: MASK_KIND.DUST_FEE,
      },
    ],
    fundings: [
      {
        wallet: WALLET_A,
        funder: BINANCE_HOT,
        sol: 12.5,
        at: 1798518998,
        slot: 487260098,
      },
    ],
  };

  const seen = new Set<string>();
  const all = parseChannels(null);
  const first = extractStreamEvents(snapshot, seen, all);

  assert.equal(first.length, 5);
  assert.deepEqual(
    first.map((e) => e.id).sort(),
    [
      "blk-487260100",
      "fee-487260100",
      `fund-487260098-${WALLET_A}-${BINANCE_HOT}`,
      `spoof-${SIG_B}`,
      `tx-${SIG_A}`,
    ].sort(),
  );

  // Sorted newest slot first.
  assert.equal(first[0].slot, 487260100);
  assert.equal(first[first.length - 1].slot, 487260098);

  const blockEv = first.find((e) => e.channel === "blocks")!;
  assert.equal(blockEv.source, "sse");
  assert.equal(blockEv.at, 1798519000_000);
  assert.match(blockEv.summary, /Block #487,260,100/);
  assert.match(blockEv.summary, /1,420 txs/);

  const swapEv = first.find((e) => e.channel === "swaps")!;
  assert.match(swapEv.summary, /BUY \$BLOOD/);
  assert.match(swapEv.summary, /2\.50 SOL/);
  assert.match(swapEv.summary, /via Axiom/);

  const spoofEv = first.find((e) => e.channel === "spoofs")!;
  assert.match(spoofEv.summary, /Spoof caught: Bot masked as Photon/);
  assert.equal(spoofEv.payload.decoyTerminal, "Photon");
  assert.equal(typeof spoofEv.payload.proof, "string");

  const fundEv = first.find((e) => e.channel === "fundings")!;
  assert.equal(fundEv.payload.funderLabel, "Binance");
  assert.equal(fundEv.payload.funderKind, "cex");
  assert.match(fundEv.summary, /Binance funded/);

  const feeEv = first.find((e) => e.channel === "fees")!;
  assert.equal(feeEv.payload.fast, 50000);
  assert.equal(feeEv.payload.ultra, 1000000);
  assert.match(feeEv.summary, /Priority fees/);

  // Re-running with the identical snapshot emits 0 duplicates.
  const second = extractStreamEvents(snapshot, seen, all);
  assert.equal(second.length, 0);

  // Next slot delta emits only new events.
  const nextSnapshot = {
    ...snapshot,
    slot: 487260101,
    at: 1798519001,
    blocks: [
      ...snapshot.blocks,
      { slot: 487260101, parent: 487260100, at: 1798519001, txCount: 980, swaps: 12 },
    ],
  };
  const third = extractStreamEvents(nextSnapshot, seen, all);
  assert.deepEqual(
    third.map((e) => e.id).sort(),
    ["blk-487260101", "fee-487260101"],
  );
});

test("extractStreamEvents supports fallback /market/explorer/overview and /live tuple formats", () => {
  const overviewFallback = {
    at: 1798519100,
    sol: 61.2,
    slot: 487260200,
    blocks: [
      // 13-element Blood SVM ExpBlock tuple
      [487260200, 487260199, 1798519100, 180, 1100, 320, 295, 1450, 2, 19, 4, 1, BLOCK_HASH],
      // 9-element `/live` Past tuple
      [487260199, BLOCK_HASH, [1, LEADER_A, 5], 64, 900, 950, 1798519099, 120, 487260198],
    ],
    txs: [
      // 15-element ExpTx tuple with terminal spoofing -> surfaces on BOTH swaps and spoofs channels
      [
        SIG_C,
        487260200,
        1798519100,
        1,
        1,
        WALLET_A,
        MINT_A,
        "SNKY",
        1.75,
        107.1,
        ORIGIN.BLOOM,
        ORIGIN.AXIOM,
        MASK_KIND.UNUSED_KEY,
        65000,
        5000,
      ],
    ],
    fundings: [
      // 5-element SVM funding tuple
      [WALLET_B, BINANCE_HOT, 3.25, 1798519095, 487260197],
    ],
  };

  const seen = new Set<string>();
  const events = extractStreamEvents(overviewFallback, seen, parseChannels(null));

  // 2 blocks + 1 swap + 1 spoof (from masked tx) + 1 funding = 5 (no fees in overview)
  assert.equal(events.length, 5);
  assert.ok(events.some((e) => e.id === "blk-487260200" && e.payload.txCount === 1100));
  assert.ok(events.some((e) => e.id === "blk-487260199" && e.payload.leaderName === "Firedancer" && e.payload.shreds === 64));
  assert.ok(events.some((e) => e.id === `tx-${SIG_C}` && e.channel === "swaps"));
  assert.ok(events.some((e) => e.id === `spoof-${SIG_C}` && e.channel === "spoofs" && e.payload.realTerminal === "Bloom"));
  assert.ok(events.some((e) => e.channel === "fundings" && e.payload.funderLabel === "Binance"));

  // Channel filter restricts output and does not pollute seenIds for excluded channels.
  const onlyBlocksSeen = new Set<string>();
  const blocksOnly = extractStreamEvents(overviewFallback, onlyBlocksSeen, new Set<StreamChannel>(["blocks"]));
  assert.equal(blocksOnly.length, 2);
  assert.equal(onlyBlocksSeen.size, 2);
});

test("extractStreamEvents bounds seenIds cleanly at 1000 entries and handles malformed inputs safely", () => {
  const seen = new Set<string>();
  const blocks = Array.from({ length: 1_150 }, (_, i) => ({
    slot: 500_000_000 + i,
    at: 1798519000 + i,
    txCount: 100 + i,
  }));

  const events = extractStreamEvents({ slot: 500_001_149, blocks }, seen, new Set<StreamChannel>(["blocks"]));
  assert.equal(events.length, 1_150);
  assert.equal(seen.size, 1_000);
  // Oldest 150 entries evicted; newest entry retained.
  assert.equal(seen.has("blk-500000000"), false);
  assert.equal(seen.has("blk-500001149"), true);

  assert.deepEqual(extractStreamEvents(null, seen, parseChannels(null)), []);
  assert.deepEqual(extractStreamEvents("not-an-object", seen, parseChannels(null)), []);
  assert.deepEqual(extractStreamEvents([], seen, parseChannels(null)), []);
});

test("buildWsSubscribe constructs exact Solana JSON-RPC subscription payloads and use-blood-stream uses blockSubscribe", () => {
  assert.equal(
    buildWsSubscribe(1, "slotSubscribe"),
    '{"jsonrpc":"2.0","id":1,"method":"slotSubscribe"}',
  );
  assert.equal(
    buildWsSubscribe(2, "blockSubscribe", ["all"]),
    '{"jsonrpc":"2.0","id":2,"method":"blockSubscribe","params":["all"]}',
  );
  assert.equal(
    buildWsSubscribe(2, "blockSubscribe", []),
    '{"jsonrpc":"2.0","id":2,"method":"blockSubscribe"}',
  );
  assert.equal(
    buildWsSubscribe(3, "signatureSubscribe", [SIG_A]),
    `{"jsonrpc":"2.0","id":3,"method":"signatureSubscribe","params":["${SIG_A}"]}`,
  );

  // Guard against the historical `blocksSubscribe` plural typo in use-blood-stream.ts
  const hookSrc = readFileSync(resolve(WEB_ROOT, "src/lib/use-blood-stream.ts"), "utf8");
  assert.ok(!hookSrc.includes("blocksSubscribe"), "use-blood-stream.ts must not contain blocksSubscribe typo");
  assert.ok(
    hookSrc.includes('sendSubscribe(socket, "blockSubscribe", ["all"])'),
    'use-blood-stream.ts must send blockSubscribe with ["all"] filter matching state/src/ws.rs',
  );
});

test("parseWsNotification decodes slot, block, signature notifications, acks, errors, and rejects malformed JSON", () => {
  // Subscription ack
  assert.deepEqual(
    parseWsNotification('{"jsonrpc":"2.0","id":1,"result":42}'),
    { ackId: 1, subscriptionId: 42 },
  );

  // JSON-RPC error object
  assert.deepEqual(
    parseWsNotification('{"jsonrpc":"2.0","id":3,"error":{"code":-32602,"message":"Invalid signature"}}'),
    { error: "Invalid signature" },
  );

  // slotNotification
  const slotEv = parseWsNotification(
    JSON.stringify({
      jsonrpc: "2.0",
      method: "slotNotification",
      params: { subscription: 42, result: { slot: 487260300, parent: 487260299, root: 487260268 } },
    }),
  );
  assert.ok(slotEv && "channel" in slotEv);
  assert.equal(slotEv.id, "ws-slot-487260300");
  assert.equal(slotEv.channel, "slot");
  assert.equal(slotEv.source, "ws");
  assert.equal(slotEv.slot, 487260300);
  assert.equal(slotEv.payload.parent, 487260299);
  assert.equal(slotEv.payload.root, 487260268);
  assert.match(slotEv.summary, /Slot #487,260,300/);

  // blockNotification (Solana / state/src/events.rs nested result.context.slot + result.value.block format)
  const nestedBlockEv = parseWsNotification(
    JSON.stringify({
      jsonrpc: "2.0",
      method: "blockNotification",
      params: {
        subscription: 43,
        result: {
          context: { slot: 487260309 },
          value: {
            slot: 487260309,
            block: {
              blockhash: BLOCK_HASH,
              previousBlockhash: "",
              parentSlot: 487260308,
              blockTime: 1798519300,
              blockHeight: null,
              transactions: [
                { transaction: { signatures: [SIG_A] }, meta: { err: null } },
                { transaction: { signatures: [SIG_B] }, meta: { err: null } },
              ],
            },
            err: null,
          },
        },
      },
    }),
  );
  assert.ok(nestedBlockEv && "channel" in nestedBlockEv);
  assert.equal(nestedBlockEv.id, "ws-blk-487260309");
  assert.equal(nestedBlockEv.channel, "blocks");
  assert.equal(nestedBlockEv.source, "ws");
  assert.equal(nestedBlockEv.slot, 487260309);
  assert.equal(nestedBlockEv.payload.parent, 487260308);
  assert.equal(nestedBlockEv.payload.hash, BLOCK_HASH);
  assert.equal(nestedBlockEv.payload.txs, 2);
  assert.equal(nestedBlockEv.payload.sigs, 2);
  assert.equal(nestedBlockEv.at, 1798519300_000);
  assert.match(nestedBlockEv.summary, /Block #487,260,309/);
  assert.match(nestedBlockEv.summary, /2 txs/);

  // blockNotification (minimal context.slot-only frame still parses without dropping)
  const contextOnlyBlockEv = parseWsNotification(
    JSON.stringify({
      jsonrpc: "2.0",
      method: "blockNotification",
      params: {
        subscription: 43,
        result: {
          context: { slot: 487260310 },
          value: { err: null },
        },
      },
    }),
  );
  assert.ok(contextOnlyBlockEv && "channel" in contextOnlyBlockEv);
  assert.equal(contextOnlyBlockEv.id, "ws-blk-487260310");
  assert.equal(contextOnlyBlockEv.slot, 487260310);

  // blockNotification (legacy flat result.slot format)
  const blockEv = parseWsNotification(
    JSON.stringify({
      jsonrpc: "2.0",
      method: "blockNotification",
      params: {
        subscription: 43,
        result: {
          slot: 487260301,
          parent: 487260300,
          leader: LEADER_A,
          txs: 1280,
          shreds: 92,
          sigs: 1410,
          verifyMs: 3.4,
          hash: BLOCK_HASH,
        },
      },
    }),
  );
  assert.ok(blockEv && "channel" in blockEv);
  assert.equal(blockEv.id, "ws-blk-487260301");
  assert.equal(blockEv.channel, "blocks");
  assert.equal(blockEv.source, "ws");
  assert.equal(blockEv.payload.leader, LEADER_A);
  assert.equal(blockEv.payload.shreds, 92);
  assert.equal(blockEv.payload.verifyMs, 3.4);
  assert.match(blockEv.summary, /1,280 txs/);

  // signatureNotification (confirmed)
  const sigOk = parseWsNotification(
    JSON.stringify({
      jsonrpc: "2.0",
      method: "signatureNotification",
      params: {
        subscription: 44,
        result: { context: { slot: 487260302 }, value: { err: null } },
      },
    }),
  );
  assert.ok(sigOk && "channel" in sigOk);
  assert.equal(sigOk.id, "ws-sig-44-487260302");
  assert.equal(sigOk.channel, "slot");
  assert.equal(sigOk.source, "ws");
  assert.equal(sigOk.payload.ok, true);
  assert.equal(sigOk.payload.err, null);
  assert.match(sigOk.summary, /confirmed at slot #487,260,302/);

  // signatureNotification (failed)
  const sigFail = parseWsNotification(
    JSON.stringify({
      jsonrpc: "2.0",
      method: "signatureNotification",
      params: {
        subscription: 45,
        result: { context: { slot: 487260303 }, value: { err: { InstructionError: [0, "Custom"] } } },
      },
    }),
  );
  assert.ok(sigFail && "channel" in sigFail);
  assert.equal(sigFail.payload.ok, false);
  assert.match(sigFail.summary, /failed at slot #487,260,303/);

  // Invalid / unknown frames return null without throwing
  assert.equal(parseWsNotification(""), null);
  assert.equal(parseWsNotification("{not-json"), null);
  assert.equal(parseWsNotification("[]"), null);
  assert.equal(parseWsNotification('{"jsonrpc":"2.0","method":"unknownNotification","params":{}}'), null);
  assert.equal(parseWsNotification('{"jsonrpc":"2.0","method":"slotNotification","params":{"result":{}}}'), null);
});

test("formatSseFrame formats valid SSE wire frames and sanitizes control newlines", () => {
  assert.equal(
    formatSseFrame("hello", { connectedAt: 1000, channels: ["blocks"] }),
    'event: hello\ndata: {"connectedAt":1000,"channels":["blocks"]}\n\n',
  );

  assert.equal(
    formatSseFrame("blocks", { slot: 42 }, "blk-42"),
    'id: blk-42\nevent: blocks\ndata: {"slot":42}\n\n',
  );

  // Header injection attempts via CR/LF in event or id are stripped.
  assert.equal(
    formatSseFrame("swaps\r\nevent: evil", "line1\nline2", "tx-1\ninjected"),
    "id: tx-1injected\nevent: swapsevent: evil\ndata: line1\ndata: line2\n\n",
  );
});

test("extractSnapshotSlot and extractStreamFees validate slot and fee telemetry safely", () => {
  assert.equal(extractSnapshotSlot({ slot: 10, blocks: [[12, 11], { slot: 15 }] }), 15);
  assert.equal(extractSnapshotSlot({ block: { slot: 99 } }), 99);
  assert.equal(extractSnapshotSlot(null), 0);

  assert.deepEqual(
    extractStreamFees({ economy: 1000, standard: 10000, fast: 50000, turbo: 250000, ultra: 1000000 }),
    { economy: 1000, standard: 10000, fast: 50000, turbo: 250000, ultra: 1000000 },
  );
  assert.equal(extractStreamFees(null), null);
  assert.equal(extractStreamFees({}), null);
  assert.equal(extractStreamFees({ standard: -5 }), null);
});

test("extractStreamEvents deduplicates overlapping swap+spoof entries and supports buy/lamports aliases", () => {
  const seen = new Set<string>();
  const snapshot = {
    slot: 487260500,
    at: 1798519500_000,
    swaps: [
      {
        signature: SIG_A,
        slot: 487260500,
        buy: false,
        trader: WALLET_A,
        mint: MINT_A,
        symbol: "TEST",
        sol: 0.45,
        origin: ORIGIN.NOVA,
        masked: ORIGIN.PHOTON,
        mask_kind: MASK_KIND.ROUTER_CONFLICT,
      },
    ],
    spoofs: [
      {
        sig: SIG_A,
        slot: 487260500,
        kind: "sell",
        signer: WALLET_A,
        mint: MINT_A,
        symbol: "TEST",
        sol: 0.45,
        origin: ORIGIN.NOVA,
        masked: ORIGIN.PHOTON,
        maskKind: MASK_KIND.ROUTER_CONFLICT,
      },
    ],
    fundings: [
      {
        to: WALLET_B,
        from: WALLET_A,
        lamports: 1_500_000_000,
        slot: 487260500,
      },
    ],
  };

  const events = extractStreamEvents(snapshot, seen, parseChannels(null));
  assert.equal(events.length, 3);
  assert.equal(events.filter((e) => e.channel === "swaps").length, 1);
  assert.equal(events.filter((e) => e.channel === "spoofs").length, 1);
  assert.equal(events.filter((e) => e.channel === "fundings").length, 1);

  const swapEv = events.find((e) => e.channel === "swaps")!;
  assert.match(swapEv.summary, /SELL \$TEST/);
  assert.equal(swapEv.at, 1798519500_000);

  const fundEv = events.find((e) => e.channel === "fundings")!;
  assert.equal(fundEv.payload.sol, 1.5);
  assert.equal(fundEv.payload.funderKind, "wallet");
});

test("extractStreamEvents decodes exact Blood SVM /market/rpc/stream tuple wire payloads", () => {
  const svmWirePayload = {
    slot: 487260900,
    at: 1798519900,
    sol: 60.42,
    accounts: 51200,
    funders: 84000,
    coins: 12500,
    fees: {
      economy: 500,
      standard: 10000,
      fast: 45000,
      turbo: 200000,
      ultra: 950000,
    },
    blocks: [
      [487260900, 487260899, 1798519900, 95, 1340, 410, 398, 1280, 1, 24, 6, 1, BLOCK_HASH],
    ],
    swaps: [
      [
        SIG_A,
        487260900,
        1798519900,
        1,
        1,
        WALLET_A,
        MINT_A,
        "BLOOD",
        3.2,
        193.34,
        ORIGIN.BLOOD,
        ORIGIN.NONE,
        MASK_KIND.NONE,
        48000,
        5000,
      ],
      [
        SIG_B,
        487260900,
        1798519900,
        1,
        2,
        WALLET_B,
        MINT_A,
        "BLOOD",
        8.5,
        513.57,
        ORIGIN.CUSTOM_BOT,
        ORIGIN.AXIOM,
        MASK_KIND.DUST_FEE,
        72000,
        15000,
      ],
    ],
    spoofs: [
      [
        SIG_B,
        487260900,
        1798519900,
        1,
        2,
        WALLET_B,
        MINT_A,
        "BLOOD",
        8.5,
        513.57,
        ORIGIN.CUSTOM_BOT,
        ORIGIN.AXIOM,
        MASK_KIND.DUST_FEE,
        72000,
        15000,
      ],
    ],
    fundings: [
      [WALLET_A, BINANCE_HOT, 5.0, 1798519899, 487260899],
    ],
  };

  const seen = new Set<string>();
  const events = extractStreamEvents(svmWirePayload, seen, parseChannels(null));

  // 1 block + 2 swaps + 1 spoof (deduped across swaps & spoofs) + 1 funding + 1 fee = 6
  assert.equal(events.length, 6);
  assert.equal(events.filter((e) => e.channel === "blocks").length, 1);
  assert.equal(events.filter((e) => e.channel === "swaps").length, 2);
  assert.equal(events.filter((e) => e.channel === "spoofs").length, 1);
  assert.equal(events.filter((e) => e.channel === "fundings").length, 1);
  assert.equal(events.filter((e) => e.channel === "fees").length, 1);
  assert.equal(extractStreamEvents(svmWirePayload, seen, parseChannels(null)).length, 0);
});
