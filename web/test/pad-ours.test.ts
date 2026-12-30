import assert from "node:assert/strict";
import { after, test } from "node:test";
import { Keypair, PublicKey } from "@solana/web3.js";
import { FINDS_OURS, isOurs, readSplit } from "../src/lib/pad/ours.ts";
import { HOUSE } from "../src/lib/pad/terms.ts";
import { curveOf, FEES, PUMP } from "../src/lib/pump-trade.ts";
import { type Page, site } from "./site.ts";

// Which coins stand on the launchpad: those whose fee is split for good, with our part in it.

const realFetch = globalThis.fetch;
after(() => {
  globalThis.fetch = realFetch;
});

const someone = () => Keypair.generate().publicKey.toBase58();
const SOL = "So11111111111111111111111111111111111111112";
const BLOOD = "SNKYX2Lf3g146FMDXri48Cqi9cWi3SStbno74Ndpump";
type Shares = [to: string, share: number][];

/** The account of a split, laid out as pump.fun has it. */
function split(mint: string, { shares = [[HOUSE, 2_000], [someone(), 8_000]] as Shares, locked = true, kind = "d84a0900388c5d4b" } = {}): Buffer {
  const data = Buffer.alloc(1024);
  data.write(kind, "hex");
  data[10] = 1;
  data.set(new PublicKey(mint).toBytes(), 11);
  data.set(new PublicKey(someone()).toBytes(), 43);
  data[75] = Number(locked);
  data.writeUInt32LE(shares.length, 76);
  shares.forEach(([to, share], i) => {
    data.set(new PublicKey(to).toBytes(), 80 + i * 34);
    data.writeUInt16LE(share, 112 + i * 34);
  });
  return data;
}
const owner = FEES.toBase58();
const ours = (data: Buffer, by = owner) => isOurs(readSplit({ owner: by, data }));

test("a coin is ours when its split is locked and our wallet stands first in it with its part", () => {
  const mint = someone();
  const other = someone();
  assert.deepEqual(readSplit({ owner, data: split(mint, { shares: [[HOUSE, 2_000], [other, 8_000]] }) })?.shares, [{ to: HOUSE, share: 2_000 }, { to: other, share: 8_000 }]);
  assert.equal(ours(split(mint)), true);
  assert.equal(ours(split(mint, { shares: [[HOUSE, 10_000]] })), true);

  assert.equal(ours(split(mint, { locked: false })), false, "one that can still be changed");
  assert.equal(ours(split(mint, { shares: [[HOUSE, 1_999], [other, 8_001]] })), false, "too small a part");
  assert.equal(ours(split(mint, { shares: [[other, 8_000], [HOUSE, 2_000]] })), false, "our wallet is not the first");
  assert.equal(ours(split(mint, { shares: [[other, 10_000]] })), false, "somebody else's");
  assert.equal(ours(split(mint, { shares: [] })), false, "nobody's");
  assert.equal(ours(split(mint, { kind: "17b7f83760d8ac60" })), false, "another kind of account");
  assert.equal(ours(split(mint), PUMP.toBase58()), false, "another program's account");
  assert.equal(ours(split(mint).subarray(0, 120)), false, "one that is cut off");
  assert.equal(isOurs(readSplit(null)), false);
});

test("what our node is asked finds the same ones", () => {
  const has = (data: Buffer) =>
    FINDS_OURS.every(({ memcmp: { offset, bytes } }) => {
      const wanted = bytes.length > 1 ? new PublicKey(bytes).toBytes() : [1];
      return data.subarray(offset, offset + wanted.length).equals(Buffer.from(wanted));
    });
  assert.equal(has(split(someone())), true);
  assert.equal(has(split(someone(), { locked: false })), false);
  assert.equal(has(split(someone(), { shares: [[someone(), 10_000]] })), false);
});

const base64 = (data: Buffer, by: string) => ({ data: [data.toString("base64"), "base64"], owner: by, lamports: 1, executable: false });

/** A site whose node has these coins, each with its pair. */
function pad(coins: { mint: string; pair: string; data?: Buffer }[], rules: Page | undefined) {
  const curves = new Map(coins.map(({ mint, pair }) => [curveOf(new PublicKey(mint)).toBase58(), pair]));
  return site({
    "rpc getProgramAccounts": (body) => {
      const [program, config] = JSON.parse(body) as [string, { filters: unknown; commitment: string }];
      assert.deepEqual([program, config.filters, config.commitment], [owner, FINDS_OURS, "processed"]);
      return coins.map(({ mint, data }) => ({ pubkey: someone(), account: base64(data ?? split(mint), owner) }));
    },
    "rpc getMultipleAccounts": (body) => {
      const [keys] = JSON.parse(body) as [string[]];
      return { context: { slot: 1 }, value: keys.map((key) => (curves.get(key) ? base64(curves.get(key) === SOL ? Buffer.alloc(32) : Buffer.from(new PublicKey(curves.get(key)!).toBytes()), PUMP.toBase58()) : null)) };
    },
    ...(rules && { "/pad/coins": rules }),
  });
}
type Server = { ourCoins: () => Promise<{ mint: string; pair: string; fees: string; burn: string | null }[]> };
const server = (at: ReturnType<typeof site>) => at.load<Server>("lib/launchpad-server.ts");

test("the list has every coin of ours with its pair and its rule, and no other", async () => {
  const [plain, held, burns, wrong] = [someone(), someone(), someone(), someone()];
  const at = pad(
    [{ mint: plain, pair: SOL }, { mint: held, pair: BLOOD }, { mint: burns, pair: BLOOD }, { mint: wrong, pair: BLOOD, data: split(wrong, { shares: [[HOUSE, 100], [someone(), 9_900]] }) }],
    () => ({ coins: [{ mint: held, fees: "holders", burn: null }, { mint: burns, fees: "burn", burn: BLOOD }] }),
  );
  const { ourCoins } = await server(at);
  const list = [
    { mint: plain, pair: SOL, fees: "creator", burn: null },
    { mint: held, pair: BLOOD, fees: "holders", burn: null },
    { mint: burns, pair: BLOOD, fees: "burn", burn: BLOOD },
  ];
  assert.deepEqual(await ourCoins(), list);
  assert.deepEqual(await ourCoins(), list);
  // The pair of a coin never changes: it is asked for once.
  assert.equal(at.asked.get("rpc getMultipleAccounts"), 1);
  assert.equal(at.asked.get("rpc getProgramAccounts"), 2);
});

test("the coins stay on the page while nobody knows their rules, and those that were known stay known", async () => {
  const mint = someone();
  const coins = [{ mint, pair: BLOOD }];
  assert.deepEqual(await (await server(pad(coins, undefined))).ourCoins(), [{ mint, pair: BLOOD, fees: "creator", burn: null }]);

  let away = false;
  const { ourCoins } = await server(pad(coins, () => (away ? new Response("", { status: 503 }) : { coins: [{ mint, fees: "holders", burn: null }] })));
  assert.equal((await ourCoins())[0].fees, "holders");
  away = true;
  assert.equal((await ourCoins())[0].fees, "holders");
});

test("a coin whose curve cannot be seen yet comes with the next look", async () => {
  const mint = someone();
  const coins = [{ mint, pair: "" }];
  const at = pad(coins, undefined);
  assert.deepEqual(await (await server(at)).ourCoins(), []);
});

test("without an answer from the chain there is no list, and no empty one either", async () => {
  await assert.rejects(async () => (await server(site({}))).ourCoins());
});
