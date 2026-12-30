import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExplorerInstructionSummary, ExplorerTxDetailData } from "../src/lib/explorer-read.ts";
import { about, coinName, did, ends, everyone, purpose, receiver, since, sol, stumble, told as say, treasures, won, worth } from "../src/lib/explorer-words.ts";

const [SYSTEM, TOKEN, ATA, BUDGET, SWAP] = ["11111111111111111111111111111111", "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL", "ComputeBudget111111111111111111111111111111", "pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA"];
const [WSOL, COIN, BOT] = ["So11111111111111111111111111111111111111112", "4cfya5iBCvuBhijhBMTY5aTfvNBqKnLPR7Uc2ZGkpump", "6Vo3245eszAb5wuqEMw8mGdbfRUdKbHhDHP5LcaGuTAB"];
const [ME, YOU, YOURS] = ["4sPEy6KkYbnzc5k3eWSq5bC6bf3Ebk5WGJjpzVh5i2vH", "DuTskeAMjTX2t554bhDgzpttqQjQLXbXQRHZDH3PuSLp", "Fj9uyxSqHAXJuRwoHBwkSgBq96cf6VpcJrkjsn26XuHP"];

const told = (program: string, type: string | null, ...accounts: string[]): ExplorerInstructionSummary => ({ program, programName: null, type, accounts });
const tx = (more: Partial<ExplorerTxDetailData>) => ({ kind: "transfer", signer: ME, mint: null, symbol: null, program: SYSTEM, programs: [], solChanges: [], tokenChanges: [], instructions: [], ...more }) as ExplorerTxDetailData;

test("SOL has as many digits as say something, and never an exponent", () => {
  assert.deepEqual([1567.2452, 70, 1.5, 0.31440085, 0.006439863, 0.000005, 0].map(sol), ["1.57K", "70", "1.50", "0.314", "0.00644", "0.000005", "0"]);
});

test("a time that has passed is told in the largest unit that says enough", () => {
  const now = 1_798_646_909_000;
  assert.deepEqual([null, now + 5_000, now - 12_000, now - 119_000, now - 180_000, now - 7_200_000, now - 400_000_000].map((at) => since(at, now)), ["", "just now", "12 seconds ago", "119 seconds ago", "3 minutes ago", "2 hours ago", "4 days ago"]);
});

test("a coin that calls itself SOL and is not goes by its address", () => {
  assert.equal(coinName({ mint: COIN, symbol: "FCR" }), "FCR");
  assert.equal(coinName({ mint: COIN, symbol: " sol " }), "4cfy…pump");
  assert.equal(coinName({ mint: COIN, symbol: null }), "4cfy…pump");
  assert.equal(coinName({ mint: WSOL, symbol: "SOL" }), null);
});

test("one that failed did nothing", () => {
  assert.equal(did({ kind: "buy", status: "ok" }), "Bought");
  assert.equal(did({ kind: "buy", status: "failed" }), "Failed to buy");
  assert.equal(did({ kind: "sell", status: "unknown" }), "Sold");
});

test("a trade goes between the wallet and the coin, the way the money goes", () => {
  const trade = { mint: COIN, symbol: "FCR" };
  assert.deepEqual(ends(tx({ kind: "buy", ...trade })).map((end) => end?.kind), ["wallet", "coin"]);
  assert.deepEqual(ends(tx({ kind: "sell", ...trade })).map((end) => end?.kind), ["coin", "wallet"]);
});

test("whoever used a program did not only send something", () => {
  const [from, to] = ends(tx({ kind: "transfer", mint: COIN, programs: [SYSTEM, BOT], instructions: [told(SYSTEM, "transfer", ME, YOU)] }));
  assert.deepEqual([from?.kind, to?.kind, to?.href], ["wallet", "program", `/explorer/address/${BOT}`]);
});

test("SOL that is sent goes to whom the transaction names", () => {
  const sent = tx({ kind: "funding", instructions: [told(ATA, "createIdempotent", ME, WSOL, YOURS, SYSTEM, TOKEN, YOU), told(SYSTEM, "transfer", ME, YOU), told(TOKEN, "transfer", BOT, ME, YOURS)] });
  assert.equal(receiver(sent), YOU);
  assert.deepEqual(ends(sent).map((end) => end?.href), [`/explorer/address/${ME}`, `/explorer/address/${YOU}`]);
});

test("coins that are sent go to the wallet behind the account, as far as the transaction says it", () => {
  const send = told(TOKEN, "transferChecked", BOT, ME, YOURS, COIN);
  assert.equal(receiver(tx({ mint: COIN, instructions: [told(ATA, "create", ME, COIN, YOURS, SYSTEM, TOKEN, YOU), send] })), YOU);
  assert.equal(receiver(tx({ mint: COIN, instructions: [send] })), YOURS);
  assert.equal(receiver(tx({ mint: COIN, instructions: [told(SYSTEM, "transfer", ME, YOU)] })), null);
});

test("who has more afterwards is better than what the instructions say, and the sender is never the one who gets it", () => {
  const change = (account: string, delta: number, owner?: string) => ({ account, before: 0, after: 0, delta, owner });
  assert.equal(receiver(tx({ solChanges: [change(ME, 9), change(YOU, 5), change(BOT, 2)], instructions: [told(SYSTEM, "transfer", ME, BOT)] })), YOU);
  assert.equal(receiver(tx({ mint: COIN, tokenChanges: [{ ...change(YOURS, 5, YOU), mint: COIN }] })), YOU);
});

test("what a transaction was for is the first program that not every transaction needs", () => {
  assert.equal(purpose({ program: TOKEN, programs: [ATA, SYSTEM, TOKEN, SWAP] }), SWAP);
  assert.equal(purpose({ program: BOT, programs: [ATA, SYSTEM] }), BOT);
  assert.equal(purpose({ program: SYSTEM, programs: [SYSTEM] }), null);
});

test("every instruction is told in plain words, by the program it is for", () => {
  const all = [told(BUDGET, "setComputeUnitLimit"), told(ATA, "createIdempotent"), told(SYSTEM, "transfer"), told(TOKEN, "transferChecked"), told(TOKEN, "syncNative"), told(TOKEN, "somethingNew"), told(SWAP, null), told(BOT, null)];
  assert.deepEqual(all.map((one) => say(one, "buy")), ["Set the fee", "Opened a coin account", "Sent SOL", "Sent coins", "Wrapped SOL", "Moved coins", "Traded on PumpSwap", "Used a program"]);
  assert.equal(say(told(SWAP, null), "transfer"), "Used PumpSwap");
});

test("a transaction that failed says at which instruction", () => {
  assert.deepEqual([stumble('{"InstructionError":[1,{"Custom":6003}]}'), stumble('{"InstructionError":[0,"InvalidAccountData"]}'), stumble("InstructionError(12, Custom(1))"), stumble('"BlockhashNotFound"'), stumble(null)], [1, 0, 12, null, null]);
});

test("everybody in a transaction is named once, who signed it first and the programs last", () => {
  const all = everyone(tx({ signers: [ME], programs: [SWAP], instructions: [told(SYSTEM, "transfer", ME, YOU), told(BOT, null, YOURS, YOU, TOKEN)] }));
  assert.deepEqual(all.map(({ address }) => address), [ME, YOU, YOURS, TOKEN, SYSTEM, BOT, SWAP]);
  assert.deepEqual(all.map(({ program }) => program), [null, null, null, "SPL Token", "System Program", "Program", "PumpSwap"]);
  assert.deepEqual(all.filter(({ signs }) => signs).map(({ address }) => address), [ME]);
});

const wallet = (more: object) => ({ address: ME, kind: "wallet", label: null, labelKind: null, solBalance: 2, solPrice: 50, account: null, mintInfo: null, nvmeTokens: [], positions: [], stats: { buys: 0, sells: 0, holdingsUsd: 0, pnlUsd: 0 }, ...more }) as never;
const held = (mint: string, valueUsd: number | null, uiAmount = 1) => ({ mint, symbol: mint === COIN ? "WIF" : null, uiAmount, valueUsd });

test("an address is worth its SOL and every coin that has a price", () => {
  assert.equal(worth(wallet({})), 100);
  assert.equal(worth(wallet({ nvmeTokens: [held(COIN, 7), held(YOU, null)] })), 107);
  assert.equal(worth(wallet({ nvmeTokens: [held(WSOL, null, 3)] })), 250);
  assert.equal(worth(wallet({ solPrice: null, stats: { holdingsUsd: 12 } })), 12);
});

test("nobody knows what a wallet won once a coin was sent to it", () => {
  const stats = { buys: 3, sells: 1, holdingsUsd: 0, pnlUsd: -4 };
  assert.equal(won(wallet({ stats, positions: [{ received: 0, buys: 3, amount: 5 }] })), -4);
  assert.equal(won(wallet({ stats, positions: [{ received: 5, buys: 3, amount: 5 }] })), null);
  assert.equal(won(wallet({ stats, positions: [{ received: 0, buys: 0, amount: 5 }] })), null);
  assert.equal(won(wallet({})), null);
});

test("the coins worth the most come first, and SOL and wrapped SOL are one", () => {
  assert.deepEqual(treasures(wallet({ nvmeTokens: [held(COIN, 120), held(WSOL, null, 1), held(YOU, 0.001)] })), [WSOL, COIN]);
  assert.deepEqual(treasures(wallet({ solBalance: 0 })), []);
});

test("an address is told by its name and what it is", () => {
  assert.deepEqual(about(wallet({ label: "Binance", labelKind: "cex" })), { title: "Binance", lead: "An exchange's wallet, worth $100." });
  assert.equal(about(wallet({ solBalance: 0 })).lead, "A wallet, and it is empty.");
  assert.deepEqual(about(wallet({ kind: "mint", mintInfo: { mint: COIN, symbol: "WIF", holders: 1347 } })), { title: "WIF", lead: "A coin that 1,347 wallets hold." });
  assert.deepEqual(about(wallet({ kind: "pool", account: { ownerName: "PumpSwap" }, nvmeTokens: [held(WSOL, 5), held(COIN, 5)] })), { title: "WIF pool", lead: "A pool on PumpSwap, worth $110." });
});
