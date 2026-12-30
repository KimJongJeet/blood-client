// What the panel of the Instant Wallet makes of an answer that lacks something. Whoever believes that a wallet is empty may
// throw it away.
import assert from "node:assert/strict";
import { test } from "node:test";
import "./site.ts";
import type { Held } from "../src/lib/token.ts";

const { afterAnswer, otherTokens, stillInside, UNREAD } = await import("../src/lib/instant-balance.ts");

const ME = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
const OTHER = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
const token = (mint: string, amount: string): Held => ({ mint, amount, symbol: mint, name: mint, image: null, decimals: 6, newer: false, price: null });
const [BLOOD, USDC] = [token("BLOOD", "5000000"), token("USDC", "7")];

test("a list of tokens that could not be read is not taken for an empty one", () => {
  assert.equal(stillInside(UNREAD), "Its balance is not known right now.");
  const refused = afterAnswer(ME, { sol: "0", tokens: [], complete: false }, UNREAD);
  assert.equal(stillInside(refused), "Its balance is not known right now.");
  assert.equal(stillInside(afterAnswer(ME, { sol: "0", tokens: [], complete: true }, refused)), null);
});

test("a list that may lack some takes no token away, a complete one does, and neither does it for another wallet", () => {
  const before = afterAnswer(ME, { sol: "500000000", tokens: [BLOOD, USDC], complete: true }, UNREAD);
  assert.equal(stillInside(before), "This wallet still holds 0.5 SOL and 2 tokens.");

  const later = afterAnswer(ME, { sol: "0", tokens: [{ ...USDC, amount: "9" }], complete: false }, before);
  assert.deepEqual(otherTokens(later).map(({ mint, amount }) => [mint, amount]), [["USDC", "9"], ["BLOOD", "5000000"]]);
  assert.equal(stillInside(afterAnswer(ME, { sol: "0", tokens: [BLOOD], complete: true }, later)), "This wallet still holds 1 token.");
  assert.deepEqual(otherTokens(afterAnswer(OTHER, { sol: "0", tokens: [], complete: false }, before)), []);
});
