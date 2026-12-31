import assert from "node:assert/strict";
import { test } from "node:test";
import { moveOf, movesBefore, say } from "../src/lib/explorer-moves.ts";
import type { ExplorerBalanceDelta, ExplorerInstructionSummary, ExplorerTxDetailData } from "../src/lib/explorer-read.ts";

const [SYSTEM, TOKEN, ATA, VOTE, SWAP] = ["11111111111111111111111111111111", "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL", "Vote111111111111111111111111111111111111111", "pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA"];
const [WSOL, USDC, COIN, OTHER, BOT] = ["So11111111111111111111111111111111111111112", "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", "4cfya5iBCvuBhijhBMTY5aTfvNBqKnLPR7Uc2ZGkpump", "2ZoemWznjiuqkSPeTJuLbPtHvSdN2EL4gxaK7kunDmAB", "6Vo3245eszAb5wuqEMw8mGdbfRUdKbHhDHP5LcaGuTAB"];
const [ME, YOU, POOL] = ["4sPEy6KkYbnzc5k3eWSq5bC6bf3Ebk5WGJjpzVh5i2vH", "DuTskeAMjTX2t554bhDgzpttqQjQLXbXQRHZDH3PuSLp", "Fj9uyxSqHAXJuRwoHBwkSgBq96cf6VpcJrkjsn26XuHP"];
const FEE = 0.000005;

const does = (program: string, type: string | null, ...accounts: string[]): ExplorerInstructionSummary => ({ program, programName: null, type, accounts });
const sol = (account: string, delta: number): ExplorerBalanceDelta => ({ account, before: 10, after: 10 + delta, delta });
const coin = (owner: string, mint: string, delta: number, before = 1000): ExplorerBalanceDelta => ({ account: `${owner.slice(0, 40)}${mint.slice(0, 4)}`, owner, mint, before, after: before + delta, delta });
const tx = (more: Partial<ExplorerTxDetailData>) => ({ sig: "5".repeat(88), slot: 1, at: 1, status: "ok", kind: "other", signer: ME, mint: null, program: SWAP, programs: [], fee: 5000, sol: null, tokens: null, solChanges: [], tokenChanges: [], instructions: [does(SWAP, null)], ...more }) as ExplorerTxDetailData;
const told = (more: Partial<ExplorerTxDetailData>, me = ME) => { const { did, mint, given, other, sol, coins } = moveOf(tx(more), me); return { did, mint, given, other, sol, coins: coins.map(({ amount }) => amount) }; };

test("a trade is told by what is more and what is less, without the fee of the transaction", () => {
  assert.deepEqual(told({ solChanges: [sol(ME, -0.5 - FEE)], tokenChanges: [coin(ME, COIN, 100), coin(POOL, COIN, -100)] }), { did: "bought", mint: COIN, given: null, other: null, sol: -0.5, coins: [100] });
  assert.deepEqual(told({ solChanges: [sol(ME, 0.5 - FEE)], tokenChanges: [coin(ME, COIN, -100), coin(POOL, COIN, 100)] }), { did: "sold", mint: COIN, given: null, other: null, sol: 0.5, coins: [-100] });
  // The SOL can lie in an account of its own.
  assert.equal(told({ solChanges: [sol(ME, -FEE)], tokenChanges: [coin(ME, COIN, 100), coin(ME, WSOL, -2)] }).sol, -2);
});

test("dollars are what a coin is paid with, and between two coins it is a swap", () => {
  assert.deepEqual(told({ solChanges: [sol(ME, -FEE)], tokenChanges: [coin(ME, COIN, 100), coin(ME, USDC, -30)] }), { did: "bought", mint: COIN, given: USDC, other: null, sol: 0, coins: [100, -30] });
  assert.deepEqual(told({ solChanges: [sol(ME, -FEE)], tokenChanges: [coin(ME, USDC, 30), coin(ME, COIN, -100)] }), { did: "sold", mint: COIN, given: USDC, other: null, sol: 0, coins: [-100, 30] });
  const { did, mint, given } = told({ solChanges: [sol(ME, -FEE)], tokenChanges: [coin(ME, COIN, 100), coin(ME, OTHER, -7)] });
  assert.deepEqual([did, mint, given], ["swapped", COIN, OTHER]);
});

test("coins that somebody sent are got, also if the wallet did not sign", () => {
  const sent = { program: TOKEN, signer: YOU, instructions: [does(TOKEN, "transferChecked")], solChanges: [sol(YOU, -FEE)], tokenChanges: [coin(YOU, OTHER, -50), coin(ME, OTHER, 50)] };
  assert.deepEqual(told(sent), { did: "got", mint: OTHER, given: null, other: YOU, sol: 0, coins: [50] });
  assert.deepEqual(told(sent, YOU), { did: "sent", mint: OTHER, given: null, other: ME, sol: 0, coins: [-50] });
  assert.equal(moveOf(tx(sent), ME).fee, null);
  assert.equal(moveOf(tx(sent), YOU).fee, FEE);
  assert.equal(told({ ...sent, tokenChanges: [coin(YOU, OTHER, -50)] }, YOU).did, "burned");
  // What it costs to open the account for them is no price.
  assert.equal(told({ ...sent, solChanges: [sol(YOU, -0.00204 - FEE)] }, YOU).did, "sent");
});

test("SOL goes from the one to the other", () => {
  const paid = { program: SYSTEM, instructions: [does(SYSTEM, "transfer", ME, YOU)], solChanges: [sol(ME, -1 - FEE), sol(YOU, 1)] };
  assert.deepEqual(told(paid), { did: "sent", mint: null, given: null, other: YOU, sol: -1, coins: [] });
  assert.deepEqual(told(paid, YOU), { did: "got", mint: null, given: null, other: ME, sol: 1, coins: [] });
});

test("one that failed did nothing, and one without known balances got nothing", () => {
  assert.deepEqual(told({ status: "failed", program: BOT, instructions: [does(BOT, null)], solChanges: [sol(ME, -FEE)] }), { did: "used", mint: null, given: null, other: BOT, sol: 0, coins: [] });
  assert.equal(told({ program: BOT, instructions: [does(BOT, null)] }).sol, 0);
});

test("a vote is a vote, and what fits nowhere is told by its first instruction", () => {
  assert.equal(told({ program: VOTE, instructions: [does(VOTE, "towerSync")], solChanges: [sol(ME, -FEE)] }).did, "voted");
  assert.equal(moveOf(tx({ program: ATA, instructions: [does(ATA, "createIdempotent")], solChanges: [sol(ME, -0.00204 - FEE)] }), ME).note, "Opened a coin account");
});

test("a coin is launched by whoever signed for the first of it", () => {
  const born = { kind: "create" as const, mint: COIN, solChanges: [sol(ME, -0.02 - FEE)], tokenChanges: [coin(POOL, COIN, 1e9, 0)] };
  assert.equal(told(born).did, "launched");
  assert.notEqual(told({ ...born, tokenChanges: [coin(POOL, COIN, 5, 1e9)] }).did, "launched");
});

test("the receipt of a pool is no coin that was bought", () => {
  assert.deepEqual(told({ solChanges: [sol(ME, -FEE)], tokenChanges: [coin(ME, OTHER, 1, 0), coin(ME, COIN, -100)] }).coins, [-100]);
});

test("on the page of a coin its own amount comes first, and who signed is told", () => {
  const { by, coins } = moveOf(tx({ solChanges: [sol(ME, -FEE)], tokenChanges: [coin(ME, OTHER, 5000), coin(ME, COIN, -7)] }), ME, COIN);
  assert.deepEqual([by, coins[0].mint], [ME, COIN]);
});

test("every kind has its words", () => {
  const names = { [COIN]: "FCR", [USDC]: "USDC", [SWAP]: "PumpSwap" };
  const one = { status: "ok" as const, mint: null, given: null, other: null, note: null };
  assert.deepEqual(say({ ...one, did: "bought", mint: COIN }, names), ["Bought", "FCR", ""]);
  assert.deepEqual(say({ ...one, did: "bought", mint: COIN, given: USDC }, names), ["Bought", "FCR", "with USDC"]);
  assert.deepEqual(say({ ...one, did: "sold", mint: COIN, given: USDC }, names), ["Sold", "FCR", "for USDC"]);
  assert.deepEqual(say({ ...one, did: "swapped", mint: COIN, given: OTHER }, names), ["Swapped", "2Zoe…DmAB", "for FCR"]);
  assert.deepEqual(say({ ...one, did: "got", other: YOU }, names), ["Got", "SOL", "from DuTs…uSLp"]);
  assert.deepEqual(say({ ...one, did: "sent", mint: COIN, other: YOU }, names), ["Sent", "FCR", "to DuTs…uSLp"]);
  assert.deepEqual(say({ ...one, did: "used", other: SWAP }, names), ["Used", "PumpSwap", ""]);
  assert.deepEqual(say({ ...one, did: "used", other: SWAP, status: "failed" }, names), ["Failed to use", "PumpSwap", ""]);
  assert.deepEqual(say({ ...one, did: "used", note: "Opened a coin account" }, names), ["Opened a coin account", "", ""]);
});

test("what our engine saw before our blocks begin comes behind them, once", () => {
  const trade = { sig: "a", mint: COIN, symbol: "FCR", buy: true, sol: 2, usd: 1, tokens: 9, priceUsd: 1, origin: 0, masked: 0, maskKind: 0 };
  const before = movesBefore({ address: ME, trades: [{ ...trade, at: 900 }, { ...trade, sig: "b", at: 100 }], fundingChain: [{ wallet: ME, funder: YOU, sol: 3, at: 300, slot: 5 }], fundedChildren: [{ wallet: YOU, funder: ME, sol: 1, at: 400, slot: 6 }] } as never, 500);
  assert.deepEqual(before.map(({ did, sol, other }) => [did, sol, other]), [["sent", -1, YOU], ["got", 3, YOU], ["bought", -2, null]]);
  assert.deepEqual(movesBefore({ address: ME, trades: [{ ...trade, at: 900 }], fundingChain: [], fundedChildren: [] } as never, null), []);
});
