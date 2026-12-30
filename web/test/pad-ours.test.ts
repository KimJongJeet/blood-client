import assert from "node:assert/strict";
import { after, test } from "node:test";
import { Keypair, PublicKey } from "@solana/web3.js";
import type { Launched, PadPage } from "../src/lib/launchpad-read.ts";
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

/** A curve that has sold so much of what it sells, and was made so many slots before slot 1,000,000. */
function curve(pair: string, sold = 0, slots = 1_000): Buffer {
  const data = Buffer.alloc(206);
  data.writeBigUInt64LE(BigInt(Math.round(793_100_000_000_000 * (1 - sold))), 24);
  data[48] = Number(sold === 1);
  if (pair !== SOL) data.set(new PublicKey(pair).toBytes(), 83);
  data.writeBigUInt64LE(BigInt(1_000_000 - slots), 166);
  return data;
}

interface Made {
  mint: string;
  /** Empty for a coin whose curve cannot be seen. */
  pair: string;
  data?: Buffer;
  sold?: number;
  name?: string;
}
/** A site whose node has these coins. */
function pad(coins: Made[], more: Record<string, Page> = {}) {
  const curves = new Map(coins.map(({ mint, pair, sold }) => [curveOf(new PublicKey(mint)).toBase58(), pair && curve(pair, sold)]));
  return site({
    "rpc getProgramAccounts": (body) => {
      const [program, config] = JSON.parse(body) as [string, { filters: unknown; commitment: string }];
      assert.deepEqual([program, config.filters, config.commitment], [owner, FINDS_OURS, "processed"]);
      return coins.map(({ mint, data }) => ({ pubkey: someone(), account: base64(data ?? split(mint), owner) }));
    },
    "rpc getMultipleAccounts": (body) => {
      const [keys] = JSON.parse(body) as [string[]];
      return { context: { slot: 1_000_000 }, value: keys.map((key) => (curves.get(key) ? base64(curves.get(key) as Buffer, PUMP.toBase58()) : null)) };
    },
    // Four slots in a second.
    "rpc getRecentPerformanceSamples": () => Array.from({ length: 60 }, () => ({ numSlots: 240, samplePeriodSecs: 60 })),
    ...Object.fromEntries(coins.filter(({ name }) => name).map(({ mint, name }) => [`/market/rpc/asset/${mint}`, () => ({ found: true, id: mint, name, symbol: name!.slice(0, 4).toUpperCase(), decimals: 6, tokenProgram: "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb", uri: "" })])),
    ...more,
  });
}
type Server = { ourCoins: () => Promise<Launched[]> };
const server = (at: ReturnType<typeof site>) => at.load<Server>("lib/launchpad-server.ts");

test("the list has every coin of ours with its pair and its rule, and no other", async () => {
  const [plain, held, burns, wrong] = [someone(), someone(), someone(), someone()];
  const at = pad(
    [{ mint: plain, pair: SOL }, { mint: held, pair: BLOOD }, { mint: burns, pair: BLOOD }, { mint: wrong, pair: BLOOD, data: split(wrong, { shares: [[HOUSE, 100], [someone(), 9_900]] }) }],
    { "/pad/coins": () => ({ coins: [{ mint: held, fees: "holders", burn: null }, { mint: burns, fees: "burn", burn: BLOOD }] }) },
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
  assert.deepEqual(await (await server(pad(coins))).ourCoins(), [{ mint, pair: BLOOD, fees: "creator", burn: null }]);

  let away = false;
  const { ourCoins } = await server(pad(coins, { "/pad/coins": () => (away ? new Response("", { status: 503 }) : { coins: [{ mint, fees: "holders", burn: null }] }) }));
  assert.equal((await ourCoins())[0].fees, "holders");
  away = true;
  assert.equal((await ourCoins())[0].fees, "holders");
});

test("a coin whose curve cannot be seen yet comes with the next look", async () => {
  assert.deepEqual(await (await server(pad([{ mint: someone(), pair: "" }]))).ourCoins(), []);
});

test("without an answer from the chain there is no list, and no empty one either", async () => {
  await assert.rejects(async () => (await server(site({}))).ourCoins());
});

const SIX: Made[] = [
  { mint: someone(), pair: SOL, name: "Red Moon" },
  { mint: someone(), pair: BLOOD, name: "Blue Moon", sold: 0.25 },
  { mint: someone(), pair: BLOOD, name: "Full Moon", sold: 1 },
  // Nobody can say what these are called.
  { mint: someone(), pair: BLOOD },
  { mint: someone(), pair: SOL },
  { mint: someone(), pair: SOL },
];
const none = { change: null, cap: null, volume: null };
/** The engine as it is with these rows, and $BLOOD among them. */
const engine = (...rows: unknown[][]): Page => () => ({ at: 1_800_004_000, since: 1_800_000_000, sol: 60, rows });
const row = (mint: string, name: string, price: number) => [mint, name, "COIN", 1_800_000_500, price, price / 60, 1_000_000_000, 12_000, 42, 18.5, 4.2, 9.1, 40, 0, null, null, null, 2, 1, 0, 1_800_003_990];

test("no coin of ours ever drops out because the engine does not know it: then its card says what the chain says", async () => {
  const silent: Page = () => new Response("", { status: 503 });
  for (const [what, says] of [["it knows nobody", engine()], ["it says nothing at all", silent]] as const) {
    const before = Date.now();
    const { status, body } = await pad(SIX, { "/market/of/*": says }).get("launchpad", {});
    const { ours, coins } = body as unknown as PadPage;
    assert.equal(status, 200, what);
    assert.deepEqual(coins.map(({ mint }) => mint), SIX.map(({ mint }) => mint), what);
    const [red, blue, full, nameless] = coins;
    const { made, ...rest } = red;
    assert.deepEqual(rest, { mint: SIX[0].mint, pair: SOL, fees: "creator", name: "Red Moon", symbol: "RED", curve: 0, bonded: false, ...none });
    // A thousand slots ago.
    assert.ok(Math.abs(before - 250_000 - made!) < 20_000, what);
    assert.ok(Math.abs(blue.curve - 25) < 1e-6 && !blue.bonded && blue.pair === BLOOD);
    assert.deepEqual([full.curve, full.bonded], [100, true]);
    assert.equal(nameless.symbol, `${SIX[3].mint.slice(0, 4)}…${SIX[3].mint.slice(-4)}`);
    assert.equal(ours?.mint, BLOOD);
  }
});

test("while nobody can tell how long a slot takes, nobody is told when a coin came out", async () => {
  const { body } = await pad(SIX, { "/market/of/*": engine(), "rpc getRecentPerformanceSamples": () => [] }).get("launchpad", {});
  assert.deepEqual((body as unknown as PadPage).coins.map(({ made }) => made), SIX.map(() => null));
});

test("what the engine knows keeps its numbers, beside those that it does not know", async () => {
  const known = SIX[1].mint;
  const { body } = await pad(SIX, { "/market/of/*": engine(row(BLOOD, "Blood", 0.0002), row(known, "Blue Moon", 0.00001)) }).get("launchpad", {});
  const { ours, coins } = body as unknown as PadPage;
  assert.equal(ours?.cap, 200_000);
  assert.equal(coins.length, SIX.length);
  for (const coin of coins) assert.equal(coin.cap, coin.mint === known ? 10_000 : null);
});

test("an engine that has only just begun does not wipe the numbers that were there a moment ago", async () => {
  let begun = true;
  const all = engine(row(BLOOD, "Blood", 0.0002), ...SIX.map(({ mint }) => row(mint, "Moon", 0.00001)));
  const at = pad(SIX, { "/market/of/*": (body) => (begun ? all(body) : engine()(body)) });
  const caps = async () => ((await at.get("launchpad", {})).body as unknown as PadPage).coins.map(({ cap }) => cap);
  assert.deepEqual(await caps(), SIX.map(() => 10_000));
  begun = false;
  assert.deepEqual(await caps(), SIX.map(() => 10_000));
});
