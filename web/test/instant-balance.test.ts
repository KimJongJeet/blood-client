// What the panel of the Instant Wallet makes of an answer that lacks something. Whoever believes that a wallet is empty may
// throw it away.
import assert from "node:assert/strict";
import { test } from "node:test";
import "./site.ts";
import type { Held } from "../src/lib/token.ts";

const { afterAnswer, afterSwap, otherTokens, stillInside, UNREAD } = await import("../src/lib/instant-balance.ts");

const ME = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
const OTHER = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
const token = (mint: string, amount: string): Held => ({ mint, amount, symbol: mint, name: mint, image: null, decimals: 6, newer: false, price: null });
const [BLOOD, USDC] = [token("BLOOD", "5000000"), token("USDC", "7")];
const SOL = token("So11111111111111111111111111111111111111112", "0");
const slot = 487_860_365;
const holds = (wallet: { sol: bigint | null; tokens: Held[] }) => [String(wallet.sol), ...wallet.tokens.map(({ mint, amount }) => `${amount} ${mint}`)];

test("a list of tokens that could not be read is not taken for an empty one", () => {
  assert.equal(stillInside(UNREAD), "Its balance is not known right now.");
  const refused = afterAnswer(ME, { sol: "0", tokens: [], complete: false, slot }, UNREAD);
  assert.equal(stillInside(refused), "Its balance is not known right now.");
  assert.equal(stillInside(afterAnswer(ME, { sol: "0", tokens: [], complete: true, slot }, refused)), null);
});

test("a list that may lack some takes no token away, a complete one does, and neither does it for another wallet", () => {
  const before = afterAnswer(ME, { sol: "500000000", tokens: [BLOOD, USDC], complete: true, slot }, UNREAD);
  assert.equal(stillInside(before), "This wallet still holds 0.5 SOL and 2 tokens.");

  const later = afterAnswer(ME, { sol: "0", tokens: [{ ...USDC, amount: "9" }], complete: false, slot }, before);
  assert.deepEqual(otherTokens(later).map(({ mint, amount }) => [mint, amount]), [["USDC", "9"], ["BLOOD", "5000000"]]);
  assert.equal(stillInside(afterAnswer(ME, { sol: "0", tokens: [BLOOD], complete: true, slot }, later)), "This wallet still holds 1 token.");
  assert.deepEqual(otherTokens(afterAnswer(OTHER, { sol: "0", tokens: [], complete: false, slot }, before)), []);
});

test("an older answer takes nothing back that a newer one has shown", () => {
  const now = afterAnswer(ME, { sol: "300", tokens: [BLOOD], complete: true, slot: slot + 400 }, UNREAD);
  // Our engine is starting again, and the state server knows the wallet as it was before the swap.
  const old = { sol: "900", tokens: [], complete: true, slot: slot + 300 };
  assert.deepEqual(holds(afterAnswer(ME, old, now)), ["300", "5000000 BLOOD"]);
  assert.deepEqual(holds(afterAnswer(ME, { ...old, sol: "299", slot: slot + 600 }, now)), ["299"]);
  assert.deepEqual(holds(afterAnswer(OTHER, old, now)), ["900"]);
  // It does for the tokens that nobody could name before.
  const part = afterAnswer(ME, { sol: "300", tokens: [BLOOD], complete: false, slot: slot + 400 }, UNREAD);
  const filled = afterAnswer(ME, { ...old, tokens: [{ ...BLOOD, amount: "1" }, USDC] }, part);
  assert.deepEqual([holds(filled), filled.whole], [["300", "5000000 BLOOD", "7 USDC"], true]);
});

test("a swap of our own shows at once, and whoever has seen its block has the last word", () => {
  const before = afterAnswer(ME, { sol: "900", tokens: [USDC], complete: true, slot }, UNREAD);
  const bought = afterSwap(slot + 200, { from: SOL, to: BLOOD, pays: 600n, out: 41n }, before);
  assert.deepEqual(holds(bought), ["300", "7 USDC", "41 BLOOD"]);
  assert.deepEqual(holds(afterSwap(slot + 210, { from: BLOOD, to: SOL, pays: 41n, out: 590n }, bought)), ["890", "7 USDC"]);
  assert.deepEqual(holds(afterSwap(slot + 210, { from: USDC, to: BLOOD, pays: 2n, out: 9n }, bought)), ["300", "5 USDC", "50 BLOOD"]);
  // For a minute the state server still tells what was there before it.
  assert.deepEqual(holds(afterAnswer(ME, { sol: "900", tokens: [USDC], complete: true, slot: slot + 100 }, bought)), holds(bought));
  assert.deepEqual(holds(afterAnswer(ME, { sol: "298", tokens: [{ ...BLOOD, amount: "40" }, USDC], complete: true, slot: slot + 200 }, bought)), ["298", "40 BLOOD", "7 USDC"]);
  // The balance after the swap was there first: it is not counted twice.
  assert.deepEqual(afterSwap(slot, { from: SOL, to: BLOOD, pays: 600n, out: 41n }, before), before);
  assert.deepEqual(afterSwap(slot, { from: SOL, to: BLOOD, pays: 600n, out: 41n }, UNREAD), UNREAD);
});
