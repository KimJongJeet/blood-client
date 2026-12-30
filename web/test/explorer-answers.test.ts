import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { after, test } from "node:test";
import { type ExplorerAddressData, type ExplorerBlockDetailData, type ExplorerOverviewData, type ExplorerTxDetailData, keepKnown, parseRpcBlock, parseSvmAddress, parseSvmTx } from "../src/lib/explorer-read.ts";
import { mute, type Page, site } from "./site.ts";

const realFetch = globalThis.fetch;
after(() => {
  globalThis.fetch = realFetch;
});

const SLOT = 487_700_000;
const SIG = "5VERv8NMvzbJMEkV8xnrLkEaWRtSz9CosKDYjCJjBRnbJLgp8uirBgmQpjKhoR4tjF3ZpRzrFmBV6UjKdiSZkQUW";
const PAYER = "83astBRguLMdt2h5U1Tpdq5tjFoJ6noeGwaY3mDLVcri";
const SYSTEM = "11111111111111111111111111111111";
const HASH = "4sGjMW1sUnHzSxGspuhpqLDx6wiyjNtZAMdL4VZHirAn";
const missing: Page = () => new Response("", { status: 404 });
const nothing: Page = () => ({ found: false });

/** A transaction of version 1 as our RPC writes it: it was seen, and nobody has run it, so there is no result. */
const seen = {
  meta: null,
  version: 1,
  transaction: {
    signatures: [SIG],
    message: {
      accountKeys: [{ pubkey: PAYER, signer: true, writable: true, source: "transaction" }],
      instructions: [{ programId: SYSTEM, accounts: [PAYER], data: "" }],
      recentBlockhash: HASH,
    },
  },
};
/** Like Solana's own RPC: whoever does not say that he can read version 1 gets none of it. */
const versioned =
  (answer: unknown): Page =>
  (body) => {
    const [, options] = JSON.parse(body) as [unknown, { maxSupportedTransactionVersion?: number } | undefined];
    if ((options?.maxSupportedTransactionVersion ?? -1) >= 1) return answer;
    return Response.json({ jsonrpc: "2.0", id: 1, error: { code: -32015, message: "Transaction version (1) is not supported by the requesting client." } });
  };

test("a transaction of version 1 is on its page, and how it ended is not said if nobody knows", async () => {
  const { get } = site({
    [`/market/explorer/tx/${SIG}`]: missing,
    [`/state/tx/${SIG}`]: nothing,
    "rpc getTransaction": versioned({ slot: SLOT, blockTime: 1_798_600_000, ...seen }),
  });
  const { status, body } = await get("explorer/tx/[sig]", { sig: SIG });
  assert.equal(status, 200);
  assert.deepEqual([body.slot, body.signer], [SLOT, PAYER]);
  assert.deepEqual([body.ok, body.status, body.execVerified, body.err, body.fee, body.units], [null, "unknown", false, null, null, null]);
});

test("a block with transactions of version 1 is on its page, with a count of those that passed only if that is known", async () => {
  const block = { blockhash: HASH, previousBlockhash: HASH, parentSlot: SLOT - 1, blockTime: 1_798_600_000, blockHeight: null, transactions: [seen], rewards: [] };
  const { get } = site({
    [`/market/explorer/block/${SLOT}`]: missing,
    [`/state/block/${SLOT}`]: nothing,
    "rpc getBlock": versioned(block),
  });
  const { status, body } = await get("explorer/block/[slot]", { slot: String(SLOT) });
  assert.equal(status, 200);
  const { block: head, txs } = body as unknown as NonNullable<ReturnType<typeof parseRpcBlock>>;
  assert.deepEqual([head.txCount, head.passed], [1, null]);
  assert.deepEqual([txs[0].sig, txs[0].ok, txs[0].status], [SIG, null, "unknown"]);

  const passed = { ...seen, meta: { err: null, fee: 5_000 } };
  assert.equal(parseRpcBlock(SLOT, { ...block, transactions: [passed] })?.block.passed, 1);
  assert.equal(parseRpcBlock(SLOT, { ...block, transactions: [passed, seen] })?.block.passed, null);
});

test("a block shows every one of its transactions, whoever has them", async () => {
  // Four hundred and twenty, and every tenth of them is a vote.
  const VOTE = "Vote111111111111111111111111111111111111111";
  const sigs = Array.from({ length: 420 }, (_, i) => SIG.slice(0, -3) + String.fromCharCode(65 + (i % 8), 65 + ((i >> 3) % 8), 65 + (i >> 6)));
  const one = (sig: string, i: number) => ({ meta: { err: null, fee: 5_000 }, version: 1, transaction: { signatures: [sig], message: { ...seen.transaction.message, instructions: [{ programId: i % 10 ? SYSTEM : VOTE, accounts: [PAYER], data: "" }] } } });
  const block = { blockhash: HASH, previousBlockhash: HASH, parentSlot: SLOT - 1, blockTime: 1_798_600_000, transactions: sigs.map(one), rewards: [] };
  const written = { found: true, slot: SLOT, blockhash: HASH, parentSlot: SLOT - 1, blockTime: 1_798_600_000, txCount: 420, signatures: sigs, transactions: sigs.map((signature) => ({ signature, execVerified: true, status: "ok", err: null })) };
  const page = async (pages: Record<string, Page>) => {
    const { timed, asked } = site({ "/market/explorer/block/*": missing, "/state/block/*": () => written, "rpc getBlock": versioned(block), ...pages });
    const { status, body, headers, ms } = await timed("explorer/block/[slot]", { slot: String(SLOT) });
    assert.equal(status, 200);
    const { txs, block: head } = body as unknown as ExplorerBlockDetailData;
    assert.equal(head.txCount, 420);
    assert.equal(new Set(txs.map(({ sig }) => sig)).size, txs.length);
    return { txs, ms, asked, keeps: /s-maxage=(\d+)/.exec(headers.get("cache-control") ?? "")?.[1] };
  };

  const old = await page({});
  assert.deepEqual([old.txs.length, old.txs.filter(({ signer, ok }) => signer === PAYER && ok).length, old.keeps], [420, 420, "3600"]);
  assert.ok(old.txs.slice(378).every(({ sig }) => sigs.indexOf(sig) % 10 === 0), "the votes come last");
  assert.deepEqual([old.asked.get("rpc getBlock"), old.asked.get(`/state/block/${SLOT}`)], [1, undefined]);
  // As long as nobody knows how one of them ended, somebody may know it in a minute.
  assert.equal((await page({ "rpc getBlock": versioned({ ...block, transactions: [...block.transactions.slice(1), { ...seen, transaction: { ...seen.transaction, signatures: [sigs[0]] } }] }) })).keeps, "60");

  // Without our RPC the state still has every signature, and how it ended.
  const short = await page({ "rpc getBlock": () => new Response("", { status: 502 }) });
  assert.deepEqual([short.txs.length, short.txs.every(({ ok }) => ok)], [420, true]);

  // What the engine knows of it stands in front, as the engine tells it.
  const trade = [sigs[300], SLOT, 1_798_600_000, true, 1, PAYER, HASH, "COIN", 2, 300, 0, 0, 0, 90_000, 5_000];
  const engine = { "/market/explorer/block/*": () => ({ block: { slot: SLOT, txCount: 420, ran: 420 }, txs: [trade] }) };
  const fresh = await page(engine);
  assert.deepEqual([fresh.txs.length, fresh.txs[0].sig, fresh.txs[0].kind, fresh.txs[0].symbol], [420, sigs[300], "buy", "COIN"]);
  // And it is there soon, also when nobody says the rest.
  const alone = await page({ ...engine, "rpc getBlock": mute });
  assert.equal(alone.txs.length, 1);
  assert.ok(alone.ms < 3_000, String(alone.ms));
});

test("a payment that the engine has only written down is not one that went well", () => {
  const payment = { sig: SIG, slot: SLOT, at: 1_798_600_000, ok: true, kind: 4, signer: PAYER, sol: 2, units: 0 };
  const written = parseSvmTx({ tx: payment });
  assert.deepEqual([written?.kind, written?.ok, written?.status, written?.execVerified], ["funding", null, "unknown", false]);
  const run = parseSvmTx({ tx: { ...payment, units: 150 } });
  assert.deepEqual([run?.ok, run?.status, run?.execVerified], [true, "ok", true]);
  const failed = parseSvmTx({ tx: { ...payment, ok: false } });
  assert.deepEqual([failed?.ok, failed?.status], [false, "failed"]);
});

test("the pages have a dash where nobody knows how it ended, and no word about it", () => {
  for (const folder of ["explorer", "trace"]) {
    const home = new URL(`../src/components/${folder}/`, import.meta.url);
    for (const file of readdirSync(home)) assert.doesNotMatch(readFileSync(new URL(file, home), "utf8"), />\s*Unverified\s*<|"Unverified"/, file);
  }
});

/** Our RPC says no, with the number and the words that Solana's own RPC has for it. */
const refused =
  (code: number, message: string): Page =>
  () =>
    Response.json({ jsonrpc: "2.0", id: 1, error: { code, message } });

test("a slot without a block, a block that we do not have and an RPC that does not answer are three different things", async () => {
  const page = async (getBlock: Page, slot = SLOT) => {
    const { get } = site({ "/live": () => ({ slot: SLOT + 9 }), "/state/block/*": nothing, "/market/explorer/block/*": missing, "rpc getBlock": getBlock });
    const { status, body } = await get("explorer/block/[slot]", { slot: String(slot) });
    return [status, body.skipped ?? false, body.error];
  };
  assert.deepEqual(await page(refused(-32007, `Slot ${SLOT} was skipped, or missing due to ledger jump to recent snapshot`)), [404, true, "Its leader did not make one."]);
  assert.deepEqual(await page(refused(-32004, `Block not available for slot ${SLOT}`)), [404, false, "It is not among our blocks."]);
  assert.deepEqual(await page(refused(-32004, "Block not available for slot"), SLOT + 5_000), [404, false, "This slot has not come yet."]);
  const old = refused(-32001, "Block 1000 cleaned up, does not exist on node. First available block: 487653414");
  assert.deepEqual(await page(old, 1000), [404, false, "Our blocks begin at slot #487,653,414."]);
  for (const silent of [() => new Response("", { status: 502 }), refused(-32603, "Internal error"), () => null]) {
    assert.deepEqual(await page(silent), [502, false, "This block cannot be read right now."]);
  }
});

test("only an RPC that has looked can say that there is no such transaction", async () => {
  const page = async (getTransaction: Page) => {
    const { get } = site({ [`/market/explorer/tx/${SIG}`]: missing, [`/state/tx/${SIG}`]: nothing, "rpc getTransaction": getTransaction });
    const { status, body } = await get("explorer/tx/[sig]", { sig: SIG });
    return [status, body.error];
  };
  assert.deepEqual(await page(() => null), [404, "There is no such transaction in our blocks."]);
  for (const silent of [() => new Response("", { status: 502 }), refused(-32016, "account state stale")]) {
    assert.deepEqual(await page(silent), [502, "This transaction cannot be read right now."]);
  }
});

test("a transaction that the state server cannot take apart has its instructions from our RPC, and waits for it only a moment", async () => {
  const bytes = { found: true, slot: SLOT, blockTime: 1_798_600_000, rawBase64: "", signers: [PAYER], programs: [SYSTEM], status: "unknown", execVerified: false };
  const transfer = { program: "system", programId: SYSTEM, parsed: { type: "transfer", info: { source: PAYER, destination: HASH, lamports: 2_000_000_000 } } };
  const whole = { slot: SLOT, blockTime: 1_798_600_000, ...seen, transaction: { ...seen.transaction, message: { ...seen.transaction.message, instructions: [transfer] } } };
  const page = (getTransaction: Page) => site({ [`/market/explorer/tx/${SIG}`]: missing, [`/state/tx/${SIG}`]: () => bytes, "rpc getTransaction": getTransaction }).timed("explorer/tx/[sig]", { sig: SIG });

  const { instructions, sol } = (await page(versioned(whole))).body as unknown as ExplorerTxDetailData;
  assert.deepEqual([instructions.map(({ type }) => type), sol], [["transfer"], 2]);

  const { status, body, ms } = await page(mute);
  assert.deepEqual([status, body.slot, body.signer], [200, SLOT, PAYER]);
  assert.ok(ms < 1_300, `${ms} ms`);
});

test("the page of an address leaves out what nobody could read, and does not say that there is none", async () => {
  const at = { slot: SLOT, exactSlot: SLOT };
  const held = { account: { lamports: 3_000_000_000, owner: SYSTEM, executable: false, space: 0, dataBase64: "" }, changedSlot: SLOT, exact: true, known: true, partial: false, slot: SLOT, stale: false, sure: true };
  const page = async (pages: Record<string, Page>) => {
    const { status, body } = await site(pages).get("explorer/address/[address]", { address: PAYER });
    return { status, ...(body as unknown as ExplorerAddressData) };
  };
  const lists = { [`/state/tokens/${PAYER}`]: () => ({ slot: SLOT, complete: false, total: null, tokens: [] }), [`/state/signatures/${PAYER}`]: () => ({ slot: SLOT, complete: false, indexedSince: SLOT - 9, signatures: [] }) };

  const alone = await page({ ...lists, "/state/accounts": () => ({ ...at, accounts: [held] }) });
  assert.deepEqual([alone.status, alone.solBalance, alone.account?.lamports, alone.traced], [200, 3, 3_000_000_000, false]);
  assert.deepEqual([alone.nvmeTokens, alone.nvmeSignatures], [undefined, undefined]);

  const empty = await page({
    [`/market/explorer/address/${PAYER}`]: missing,
    [`/state/signatures/${PAYER}`]: () => ({ slot: SLOT, complete: true, signatures: [] }),
    "/state/accounts": () => ({ ...at, accounts: [{ ...held, account: null }] }),
  });
  assert.deepEqual([empty.solBalance, empty.account, empty.traced, empty.nvmeSignatures], [0, null, undefined, []]);

  const engine = { address: PAYER, sol: 60, positions: [], trades: [] };
  const unread = await page({ [`/market/explorer/address/${PAYER}`]: () => engine });
  assert.deepEqual([unread.status, unread.solBalance, unread.account, unread.traced], [200, null, null, undefined]);

  assert.equal((await page({})).status, 502);
});

test("a coin without a price has no worth and no gain, and then nobody knows the gain of its owner", async () => {
  const position = (amount: number, worth: number, pnl: number) => [HASH, "COIN", "Coin", amount, worth, 50, 20, pnl, 1, 1, 0, SLOT, 0];
  const page = async (...positions: unknown[]) => {
    const [, , , held] = positions[0] as number[];
    const { body } = await site({
      [`/market/explorer/address/${PAYER}`]: () => ({ address: PAYER, sol: 60, positions, trades: [] }),
      [`/state/tokens/${PAYER}`]: () => ({ slot: SLOT, complete: true, total: 1, tokens: held ? [{ pubkey: SYSTEM, mint: HASH, amount: String(held), decimals: 0, program: "spl-token" }] : [] }),
    }).get("explorer/address/[address]", { address: PAYER });
    const { positions: [first], stats } = body as unknown as ExplorerAddressData;
    return [first.worthUsd, first.pnlUsd, stats.pnlUsd];
  };
  assert.deepEqual(await page(position(1_000, 0, -30)), [null, null, null]);
  assert.deepEqual(await page(position(0, 0, -30)), [0, -30, -30]);
  assert.deepEqual(await page(position(1_000, 40, 10)), [40, 10, 10]);
});

test("whoever has never traded has won nothing, whatever was sent to them", async () => {
  const page = async (buys: number) => {
    const gift = [HASH, "COIN", "Coin", 1_000, 216, 0, 0, 216, buys, 0, 0, SLOT, 0];
    const known = { address: PAYER, sol: 60, positions: [gift], trades: [], stats: { coinsTraded: 1, buys, sells: 0, pnlUsd: 216 } };
    const { body } = await site({
      [`/market/explorer/address/${PAYER}`]: () => known,
      [`/state/tokens/${PAYER}`]: () => ({ slot: SLOT, complete: true, total: 1, tokens: [{ pubkey: SYSTEM, mint: HASH, amount: "1000", decimals: 0, program: "spl-token" }] }),
    }).get("explorer/address/[address]", { address: PAYER });
    return [parseSvmAddress(PAYER, known)?.stats.pnlUsd, (body as unknown as ExplorerAddressData).stats.pnlUsd];
  };
  assert.deepEqual(await page(0), [null, null]);
  assert.deepEqual(await page(1), [216, 216]);
});

test("a wallet holds what the chain says, not what the engine had to guess, and without the whole list nobody knows its gain", async () => {
  const guessed = [HASH, "COIN", "Coin", 1_000_000_000, 280_000, 178, 1_058, 280_880, 1, 5, 0, SLOT, 0];
  const page = async (tokens: unknown, position = guessed) => {
    const { body } = await site({
      [`/market/explorer/address/${PAYER}`]: () => ({ address: PAYER, sol: 60, positions: [position], trades: [] }),
      ...(tokens ? { [`/state/tokens/${PAYER}`]: () => tokens } : {}),
    }).get("explorer/address/[address]", { address: PAYER });
    const { positions: [first], stats } = body as unknown as ExplorerAddressData;
    return [first.amount, first.worthUsd, first.pnlUsd, stats.holdingsCount, stats.holdingsUsd, stats.pnlUsd];
  };
  const row = (pubkey: string, amount: number) => ({ pubkey, mint: HASH, amount: String(amount), decimals: 0, program: "spl-token" });
  assert.deepEqual(await page({ slot: SLOT, complete: true, total: 0, tokens: [] }), [0, 0, null, 0, 0, null]);
  // Two accounts of the same coin count together, at the price that the guess had: 280,000 for a billion.
  assert.deepEqual(await page({ slot: SLOT, complete: true, total: 2, tokens: [row(SYSTEM, 600_000), row(HASH, 400_000)] }), [1_000_000, 280, null, 1, 280, null]);
  assert.deepEqual(await page({ slot: SLOT, complete: false, total: 9_000, tokens: [row(SYSTEM, 1_000_000)] }), [null, null, null, 0, 0, null]);
  assert.deepEqual(await page(null), [null, null, null, 0, 0, null]);
  // Where the engine had the amount right its gain counts, and an engine that does not say one has none.
  const known = guessed.with(3, 500).with(4, 50).with(7, 90);
  const holds = { slot: SLOT, complete: true, total: 1, tokens: [row(SYSTEM, 500)] };
  assert.deepEqual(await page(holds, known), [500, 50, 90, 1, 50, 90]);
  assert.deepEqual(await page(holds, known.toSpliced(7, 1)), [500, 50, null, 1, 50, null]);
});

test("the explorer's front page takes the leaders and the head from the state server's own addresses", async () => {
  const { get, asked } = site({
    "/state/v1/schedule": () => ({ upcoming: [{ slot: SLOT, turn: SLOT / 4, leader: PAYER }] }),
    "/state/v1/live": () => ({ slot: SLOT + 1, live: { slot: SLOT + 1, passed: 12, missed: 3, nodes: 900 } }),
    "/market/explorer/overview": () => ({ blocks: [{ slot: SLOT, at: 1_798_600_000, txCount: 5 }], txs: [], fundings: [] }),
  });
  const { status, body } = await get("explorer/overview", {});
  const { blocks, slot, passedBlocks, svmCoins, svmMeanUs } = body as unknown as ExplorerOverviewData;
  assert.deepEqual([status, slot, passedBlocks, blocks[0].leader], [200, SLOT + 1, 12, PAYER]);
  assert.deepEqual([svmCoins, svmMeanUs], [null, null]);
  assert.deepEqual([asked.has("/v1/schedule"), asked.has("/v1/live")], [false, false]);
  assert.equal((await site({}).get("explorer/overview", {})).status, 502);
});

test("a figure that one answer does not have stays as it was", () => {
  const last = { at: 5, solPrice: 60, slot: SLOT, passedBlocks: 12, missedBlocks: 3, nodes: 900, svmReady: true, svmCoins: 60_000, svmTrades: 9, svmFunders: 8, svmMeanUs: 700, blocks: [{ slot: SLOT }], txs: [{ sig: SIG }], fundings: [] } as unknown as ExplorerOverviewData;
  const next = { ...last, at: 6, slot: SLOT + 1, passedBlocks: 13, solPrice: null, svmCoins: null, txs: [], blocks: [{ slot: SLOT + 1 }] } as unknown as ExplorerOverviewData;
  assert.equal(keepKnown(next, null), next);
  assert.deepEqual(keepKnown(next, last), { ...next, solPrice: 60, svmCoins: 60_000, txs: last.txs });
});
