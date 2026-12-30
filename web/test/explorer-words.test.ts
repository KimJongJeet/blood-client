import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExplorerInstructionSummary, ExplorerTxDetailData } from "../src/lib/explorer-read.ts";
import { coinName, did, ends, purpose, receiver, since, sol, steps } from "../src/lib/explorer-words.ts";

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

test("the steps are in plain words, without what only sets the fee, and twice the same stands once", () => {
  const all = steps(tx({ kind: "buy", instructions: [told(BUDGET, "setComputeUnitLimit"), told(ATA, "createIdempotent"), told(ATA, "createIdempotent"), told(SYSTEM, "transfer", ME, YOURS), told(TOKEN, "syncNative", YOURS), told(SWAP, null), told(BOT, null), told(TOKEN, "closeAccount", YOURS)] }));
  assert.deepEqual(all.map(({ said }) => said), ["Opened a coin account, twice", "Sent SOL", "Wrapped SOL", "Traded on PumpSwap", "Used a program", "Closed an account"]);
  assert.deepEqual(all.map(({ to }) => to), [null, YOURS, null, null, BOT, null]);
});

test("two payments to two wallets are two steps", () => {
  assert.equal(steps(tx({ instructions: [told(SYSTEM, "transfer", ME, YOU), told(SYSTEM, "transfer", ME, BOT), told(SYSTEM, "transfer", ME, BOT)] })).length, 2);
});
