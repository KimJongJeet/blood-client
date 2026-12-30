import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, test } from "node:test";
import { canFreeze, caresOf, freezable, poolOff } from "../src/lib/pool-cares.ts";
import { SOL_MINT, type Token, USDC_MINT } from "../src/lib/token.ts";

const token = (mint: string, symbol: string, decimals: number): Token => ({ mint, symbol, decimals, name: symbol, image: null, newer: false, price: null });
const [SOL, BLOOD] = [token(SOL_MINT, "SOL", 9), token("SNKYX2Lf3g146FMDXri48Cqi9cWi3SStbno74Ndpump", "BLOOD", 6)];
const COSTS = [60, 60 / 154_000];
/** A pool of one SOL and so many BLOOD, where the market gives 154,000 for one. */
const off = (blood: number, costs: (number | null)[] = COSTS) => poolOff(SOL, BLOOD, [10n ** 9n, BigInt(Math.round(blood * 1e6))], costs);
const near = (a: number | null, b: number) => assert.ok(a !== null && Math.abs(a - b) < 1e-6, `${a} is not ${b}`);

const site = globalThis.fetch;
afterEach(() => void (globalThis.fetch = site));

test("a price off the market is bad for whoever fills the pool, in either direction", () => {
  near(off(154_000), 0);
  near(off(77_000), 0.5);
  near(off(308_000), 0.5);
  near(off(1_540_000), 0.9);
  near(poolOff(BLOOD, SOL, [308_000_000_000n, 10n ** 9n], [...COSTS].reverse()), 0.5);
  assert.equal(off(77_000, [60, null]), null, "nobody knows what a coin without a market is worth");
  assert.equal(off(77_000, []), null, "nor before the prices have come");
  assert.equal(off(0), null, "nor before there is an amount of both");
  assert.equal(poolOff(SOL, BLOOD, [0n, 0n], COSTS), null, "and a pool that is there says nothing before somebody types");
});

test("says it in the words of the swap card, and only when there is something to say", () => {
  assert.deepEqual(caresOf(null, []), {});
  assert.deepEqual(caresOf(off(150_000), []), {}, "two prices are never of the same second");
  assert.deepEqual(caresOf(off(308_000), []), { price: "This price is 50% worse than the market." });
  assert.deepEqual([0.09, 0.1].map((off) => caresOf(off, [])), [{}, { price: "This price is 10% worse than the market." }]);
  assert.deepEqual(caresOf(0, ["USDC"]), { freeze: "The maker of USDC can freeze this pool." });
  assert.deepEqual(caresOf(0.9, ["USDC", "USDT"]), { price: "This price is 90% worse than the market.", freeze: "The makers of USDC and USDT can freeze this pool." });
  assert.match(readFileSync(new URL("../src/components/trade/SwapCard.tsx", import.meta.url), "utf8"), /This price is \$\{[^}]+\} \$\{off > 0 \? "worse" : "better"\} than the market\./);
});

/** The account of a mint: who may make more of it, how much there is, its decimals, that it is one, and who may freeze it. */
function mintOf(freezer: boolean, extensions = 0): { data: [string, string] } {
  const bytes = Buffer.alloc(82 + extensions, 7);
  bytes.writeUInt32LE(0, 0);
  bytes.writeUInt32LE(freezer ? 1 : 0, 46);
  return { data: [bytes.toString("base64"), "base64"] };
}

test("reads from the mint whether its tokens can be frozen", async () => {
  assert.equal(canFreeze(mintOf(true)), true);
  assert.equal(canFreeze(mintOf(false)), false);
  assert.equal(canFreeze(mintOf(true, 200)), true, "Token-2022 writes more behind it");
  assert.equal(canFreeze(null), null);
  assert.equal(canFreeze({ data: ["", "base64"] }), null);

  const asked: unknown[] = [];
  globalThis.fetch = (async (_: string, { body }: { body: string }) => {
    asked.push(JSON.parse(body));
    return Response.json({ jsonrpc: "2.0", id: 1, result: { context: { slot: 1 }, value: [mintOf(false), mintOf(true)] } });
  }) as unknown as typeof fetch;
  assert.deepEqual(await freezable([SOL_MINT, USDC_MINT]), [USDC_MINT]);
  assert.deepEqual(asked, [{ jsonrpc: "2.0", id: 1, method: "getMultipleAccounts", params: [[SOL_MINT, USDC_MINT], { encoding: "base64" }] }]);
  globalThis.fetch = (async () => Response.json({ jsonrpc: "2.0", id: 1, error: { code: -32_005, message: "The node is behind." } })) as typeof fetch;
  await assert.rejects(freezable([SOL_MINT, USDC_MINT]), /behind/, "what nobody could read is asked for again");
});

test("both cards that take money into a pool say it", () => {
  for (const card of ["OpenPool", "Fill"]) assert.match(readFileSync(new URL(`../src/components/pools/${card}.tsx`, import.meta.url), "utf8"), /<Cares a=\{[^}]+\} b=\{[^}]+\} has=/, card);
});
