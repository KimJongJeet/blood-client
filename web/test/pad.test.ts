import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { PublicKey, type TransactionInstruction, VersionedMessage } from "@solana/web3.js";
import { type MintOf, SOL, TOKEN, TOKEN_2022 } from "../src/lib/amm.ts";
import { messageV1, transactionV1, V1_BYTES } from "../src/lib/pad/message.ts";
import { create, openSplit, type Pair, setSplit, sweep } from "../src/lib/pad/pump.ts";
import { capsOf, CURVE, HOUSE, raiseOf, startOf, textsFit } from "../src/lib/pad/terms.ts";
import { type Hop, multiHop } from "../src/lib/pump-trade.ts";

// What the launchpad asks pump.fun for, held against what pump.fun's own library (4.3.2) builds for the same keys.

interface Built {
  program: string;
  /** Each account, and behind it whether it signs and is written. */
  keys: string[];
  data: string;
}
const { keys, text, built }: { keys: Record<"mint" | "user" | "other" | "mid" | "slice", string>; text: { name: string; symbol: string; uri: string }; built: Record<string, Built> } = JSON.parse(
  readFileSync(new URL("./fixtures/pad.json", import.meta.url), "utf8"),
);
const [mint, user, other, mid, slice] = [keys.mint, keys.user, keys.other, keys.mid, keys.slice].map((key) => new PublicKey(key));
const token = (address: string, program = TOKEN): MintOf => ({ mint: new PublicKey(address), program });
const BLOOD = token("SNKYX2Lf3g146FMDXri48Cqi9cWi3SStbno74Ndpump", TOKEN_2022);
const [USDC, ZEC] = [token("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"), token("A7bdiYdS5GjqGFtxf17ppRHtDKPkkRqbKtR27dxvQXaS")];
const MID: MintOf = { mint: mid, program: TOKEN_2022 };
const COIN: MintOf = { mint, program: TOKEN_2022 };
const inPool: Hop = { base: BLOOD, quote: SOL, at: "pool" };

const same = (name: string, ours: TransactionInstruction) =>
  assert.deepEqual(
    { program: ours.programId.toBase58(), keys: ours.keys.map(({ pubkey, isSigner, isWritable }) => `${pubkey.toBase58()} ${isSigner ? "s" : ""}${isWritable ? "w" : ""}`.trim()), data: ours.data.toString("hex") },
    built[name],
    name,
  );

test("a coin is made as pump.fun's own library makes it, with every kind of pair", () => {
  const born = (pair: Pair, fee: number) => create({ mint, user, ...text, fee, pair });
  same("create, SOL", born(SOL, 0));
  same("create, USDC", born(USDC, 0));
  same("create, ZEC", born(ZEC, 100));
  same("create, a coin in its pool", born({ ...BLOOD, hops: [inPool] }, 100));
  same("create, a coin on its curve that stands on one in its pool", born({ ...MID, hops: [{ base: MID, quote: BLOOD, at: "curve" }, inPool] }, 100));
});

test("the split is opened, set and paid into as pump.fun's own library does it", () => {
  same("open the split", openSplit(mint, user));
  const shares = [{ to: new PublicKey(HOUSE), share: 2_000 }, { to: other, share: 8_000 }];
  same("set the split, SOL", setSplit(mint, user, SOL, shares));
  same("set the split, a coin", setSplit(mint, user, BLOOD, shares));
  same("sweep, SOL", sweep(user, mint, SOL));
  same("sweep, a coin", sweep(user, mint, BLOOD));
});

test("a swap through several coins is what pump.fun's own library builds", () => {
  const hops: Hop[] = [{ base: COIN, quote: BLOOD, at: "curve" }, inPool];
  same("up to a coin", multiHop(user, { hops, buys: true, amount: 1_000_000_000n, least: 12_345n, sliceTo: slice }));
  same("down to SOL", multiHop(user, { hops, buys: false, amount: 987_654_321_000n, least: 1n, sliceTo: slice }));
});

test("a transaction of version 1 reads back as what was put in", () => {
  const steps = [create({ mint, user, ...text, fee: 100, pair: { ...BLOOD, hops: [inPool] } }), openSplit(mint, user)];
  const blockhash = other.toBase58();
  const message = messageV1(user, blockhash, steps, { units: 700_000, tip: 12_345n });
  const read = VersionedMessage.deserialize(message);
  assert.equal(read.version as number, 1);
  assert.equal(read.recentBlockhash, blockhash);
  const all = read.staticAccountKeys;
  assert.ok(all[0].equals(user) && all[1].equals(mint));
  assert.deepEqual([read.header.numRequiredSignatures, read.header.numReadonlySignedAccounts], [2, 0]);
  assert.equal(new Set(all.map(String)).size, all.length);
  read.compiledInstructions.forEach(({ programIdIndex, accountKeyIndexes, data }, i) => {
    assert.ok(all[programIdIndex].equals(steps[i].programId));
    assert.deepEqual([...accountKeyIndexes].map((at) => all[at].toBase58()), steps[i].keys.map(({ pubkey }) => pubkey.toBase58()));
    assert.ok(Buffer.from(data).equals(steps[i].data));
    for (const [k, { isSigner, isWritable }] of steps[i].keys.entries()) {
      const at = accountKeyIndexes[k];
      // An account may be more than one step asks for, never less.
      assert.ok(!isSigner || read.isAccountSigner(at));
      assert.ok(!isWritable || read.isAccountWritable(at));
    }
  });
  const whole = transactionV1(message, [null, new Uint8Array(64).fill(7)]);
  assert.equal(whole.length, message.length + 128);
  assert.ok(whole.length < V1_BYTES);
  assert.deepEqual([whole[0], whole[message.length], whole[message.length + 64]], [0x81, 0, 7]);
});

test("what a curve starts with, and what its coins are worth when it opens and when it is sold out", () => {
  // A curve in SOL starts with 30, and 85 of them fill it.
  assert.equal(startOf(30_000_000_000n, []), 29_999_999_999n);
  assert.equal(raiseOf(30_000_000_000n), 85_005_359_056n);
  const { start, bond } = capsOf(30_000_000_000n);
  assert.ok(Math.abs(start / 1e9 - 27.96) < 0.01);
  assert.ok(Math.abs(bond / 1e9 - 410.88) < 0.01);
  assert.equal(CURVE.counts - CURVE.sells, 279_900_000_000_000n);
});

test("pump.fun takes three texts of a certain length", () => {
  const uri = "https://node.bloodclient.app/m/abcd1234";
  assert.equal(textsFit("Blood", "BLOOD", uri), true);
  assert.equal(textsFit("a".repeat(33), "BLOOD", uri), false);
  // Six letters of three bytes each are eighteen.
  assert.equal(textsFit("血".repeat(11), "BLOOD", uri), false);
  assert.equal(textsFit("Blood", "B".repeat(14), uri), false);
  assert.equal(textsFit("a".repeat(20), "b".repeat(10), "c".repeat(7)), false);
});
