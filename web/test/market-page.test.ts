import assert from "node:assert/strict";
import { after, test } from "node:test";
import { PublicKey } from "@solana/web3.js";
import { deriveMetaplexMetadataPda, METAPLEX_METADATA_PROGRAM_ID } from "../src/lib/coin-image.ts";
import type { ExplorerAddressData } from "../src/lib/explorer-read.ts";
import { readCoins, readOurPools } from "../src/lib/ours-read.ts";
import { TOKEN_PROGRAM } from "../src/lib/safety-read.ts";
import { type Page, site } from "./site.ts";
import { bytesOf, POOLS, TRUMP, vault } from "./trump.ts";

const realFetch = globalThis.fetch;
after(() => {
  globalThis.fetch = realFetch;
});

// Our node, with two of TRUMP's pools that its engine does not read: one of Meteora and one of Orca.

const [COPY, DEAD, USDC, JUP] = ["8Nushf96rj4Sk9B1YkGP67mgfJpXrqp8gEyogQeepump", "588pvFZCjehjp1L8cySQepwx25NfkvVwrLMr2GfKpump", "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN"];
const [ME, SYSTEM] = ["83astBRguLMdt2h5U1Tpdq5tjFoJ6noeGwaY3mDLVcri", PublicKey.default.toBase58()];
type Account = { owner: string; data: Uint8Array };
/** Any address, always the same for a number. */
const place = (n: number) => new PublicKey(Buffer.alloc(32, n)).toBase58();
/** What the chain says a coin is called, with the address of a file that its maker keeps. */
const named = (mint: string, ...words: string[]) => {
  const text = (value: string) => Buffer.concat([Buffer.from(new Uint32Array([value.length]).buffer), Buffer.from(value)]);
  return { owner: METAPLEX_METADATA_PROGRAM_ID, data: Buffer.concat([Buffer.from([4]), new PublicKey(ME).toBuffer(), new PublicKey(mint).toBuffer(), ...words.map(text), Buffer.alloc(8)]) };
};
const mintOf = (supply: bigint) => {
  const data = new Uint8Array(82);
  new DataView(data.buffer).setBigUint64(36, supply, true);
  data.set([6, 1], 44);
  return { owner: TOKEN_PROGRAM, data };
};
/** The root of its price is a quarter, and SOL has a thousand times the units of a dollar. */
const solPool = () => {
  const data = Buffer.alloc(1_544);
  ["So11111111111111111111111111111111111111112", USDC].forEach((key, i) => new PublicKey(key).toBuffer().copy(data, 73 + i * 32));
  data.writeBigUInt64LE(1n << 62n, 253);
  return { owner: "CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK", data };
};
const VAULTS: [coins: string, money: string][] = [
  ["DBxLBME3MbN1oEQhah8adNxYFwuLwhkr7BM3SEJ4uoTC", "HbFACE7GxA7XP9PrwYBiR7ZvBbQh7fmUFcRJWrPDt51M"],
  ["5hSskQ2oidp518ok5ycpYZvmpsX23Qoa6bw8HFKcP1ro", "3D8mjpfA89AQvBfj56hhDsVMoLHYLahCEWyxdX9C9zdQ"],
];
const pools = POOLS.slice(0, 2).map(([address, owner, size, head]): [string, Account] => [address, { owner, data: bytesOf(size, head) }]);
const has = new Map<string, Account>([
  [TRUMP, mintOf(1_000_000_000_000_000n)],
  [DEAD, mintOf(1_000_000_000_000_000n)],
  [deriveMetaplexMetadataPda(DEAD)!, named(DEAD, "Dead Coin", "DEAD", "https://maker.example.com/dead.json")],
  [ME, { owner: SYSTEM, data: new Uint8Array() }],
  ["3ucNos4NbumPLZNWztqGHNFFgkHeRMBQAVemeeomsUxv", solPool()],
  ...pools,
  ...VAULTS.flatMap(([coins, money], i): [string, Account][] => [[coins, vault(BigInt(4 - i * 2) * 1_000_000_000_000n)], [money, vault(BigInt(3 - i * 2) * 1_000_000_000_000n)]]),
]);
const base64 = (data: Uint8Array) => Buffer.from(data).toString("base64");
const state: Page = (body) => ({
  slot: 9,
  exactSlot: 9,
  accounts: body.split("\n").filter(Boolean).map((key) => {
    const one = has.get(key);
    return { account: one ? { dataBase64: base64(one.data), executable: false, lamports: 1, owner: one.owner, space: one.data.length } : null, changedSlot: 9, exact: true, known: true, partial: false, slot: 9, stale: false, sure: true };
  }),
});
/** Whose accounts have the most of a coin in them: those of TRUMP belong to its pools. */
const fullest: Page = (body) => {
  const [, { filters: [{ memcmp }] }] = JSON.parse(body) as [string, { filters: [{ memcmp: { bytes: string } }] }];
  const owners = memcmp.bytes === TRUMP ? pools.map(([address]) => address) : [];
  const account = (owner: string) => ({ lamports: 1, owner: TOKEN_PROGRAM, executable: false, data: [base64(Buffer.concat([new PublicKey(owner).toBuffer(), Buffer.alloc(8, 1)])), "base64"] });
  return { context: { slot: 9 }, value: { accounts: owners.map((owner) => ({ pubkey: owner, account: account(owner) })) } };
};

const quiet = [0, 0, 0, 0, 0, 0, 0, 0];
const row = (mint: string, symbol: string, made: number, price: number | null, hollow = 0) =>
  [mint, symbol, symbol, made, price, price, 1_000_000_000, price && 640, null, null, null, null, null, 0, null, null, null, null, null, 0, 1_798_600_000, quiet, quiet, quiet, quiet, quiet, 1_798_600_000, 9, 0, hollow, 0];
const rows = (...all: unknown[][]): Page => () => ({ at: 1_798_600_000, since: 1_798_400_000, sol: 60, rows: all });
const real = row(TRUMP, "TRUMP", 0, 0.7575, 1);
const node = (more: Record<string, Page> = {}) => site({
  "/market/find/trump": rows(row(COPY, "TRUMP", 1_798_500_000, 0.00001), row(DEAD, "trump", 0, null)),
  [`/market/of/${TRUMP}`]: rows(real),
  [`/market/of/${[TRUMP, DEAD].sort().join(",")}`]: rows(real, row(DEAD, "trump", 0, null)),
  [`/market/pools/${TRUMP}`]: () => ({ at: 1, since: 1, pools: [["HKuJrP5tYQLbEUdjKwjgnHs2957QKjR2iWhJKTtMa1xs", "Raydium CPMM", "USDC", 1_280, 56.8, 7, -0.29, 0]] }),
  "/state/accounts": state,
  "/state/health": () => ({ snapshotReady: true }),
  "rpc getProgramAccountsV2": fullest,
  ...more,
});
const coins = async (home: ReturnType<typeof node>, ...path: string[]) => readCoins((await home.get("market/[...path]", { path })).body)!.coins.map(({ market }) => market);
const near = (a: number | null | undefined, b: number) => assert.ok(a && Math.abs(a / b - 1) < 1e-4, `${a} is not ${b}`);

test("a word finds the coin that everybody means by it before its copies, at the price of its deepest pool", async () => {
  const home = node();
  const found = await coins(home, "find", "trump");
  assert.deepEqual(found.map(({ mint }) => mint), [TRUMP, COPY, DEAD]);
  near(found[0].price, 0.74912);
  near(found[0].cap, 749_120_000);
  assert.deepEqual([found[0].elsewhere, found[1].price, found[2].price], ["nothing", 0.00001, null]);
  // Nobody looks for the pools of the copies.
  assert.equal(home.asked.get("rpc getProgramAccountsV2"), 1);
});

test("a coin costs the same on its own page, in a list, in the list of its pools and as a token to swap", async () => {
  const home = node();
  const [[alone], list, { body }, token] = [await coins(home, "of", TRUMP), await coins(home, "of", `${DEAD},${TRUMP}`), await home.get("market/[...path]", { path: ["pools", TRUMP] }), await home.get("tokens/[mint]", { mint: TRUMP })];
  near(alone.price, 0.74912);
  assert.deepEqual([list.map(({ mint, price }) => [mint, price]), (token.body.token as { price: number }).price], [[[TRUMP, alone.price], [DEAD, null]], alone.price]);
  const its = readOurPools(body)!;
  assert.deepEqual(its.pools.map(({ dex, volume }) => [dex, volume]), [["Meteora DLMM", null], ["Orca", null], ["Raydium CPMM", 56.8]]);
  near(its.liquidity, alone.liquidity!);
});

/** A wallet with a thousand of three coins, as the chain has it, and with what the engine makes of the two that it has seen trades of. */
const holder = (more: Record<string, Page> = {}) => {
  const three = [TRUMP, COPY, DEAD];
  const priced = (mint: string, priceUsd: number) => ({ mint, symbol: "TRUMP", name: "TRUMP", amountRaw: "1000000000", decimals: 6, uiAmount: 1_000, priceUsd, valueUsd: priceUsd * 1_000, tokenProgram: TOKEN_PROGRAM });
  return node({
    [`/state/tokens/${ME}`]: () => ({ slot: 9, complete: true, total: 3, tokens: three.map((mint, i) => ({ pubkey: place(i + 1), mint, owner: ME, amount: "1000000000", program: TOKEN_PROGRAM, slot: 9, lamports: 1, dataBase64: "", decimals: 6 })) }),
    [`/market/rpc/tokens/${ME}`]: () => ({ at: 1, slot: 9, owner: ME, tokens: [priced(TRUMP, 0.7575), priced(COPY, 0.00001)] }),
    // Bought for 500, and worth 757.5 by the price in the small pool. What the other one is called it does not know.
    [`/market/explorer/address/${ME}`]: () => ({
      address: ME,
      sol: 60,
      positions: [[TRUMP, "TRUMP", "TRUMP", 1_000, 757.5, 500, 0, 257.5, 1, 0, 0, 9, 0], [DEAD, "", "", 1_000, 0, 6, 0, 0, 1, 0, 0, 9, 0]],
      trades: [["2".repeat(87), DEAD, "", 1_798_600_000, 1, 0.1, 6, 1_000, 0.006, 0, 0, 0]],
    }),
    [`/market/of/${[...three].sort().join(",")}`]: rows(real, row(COPY, "TRUMP", 1_798_500_000, 0.00001), row(DEAD, "", 0, null)),
    ...more,
  });
};
const costs = async (home: ReturnType<typeof node>) => new Map(((await home.get("wallet/[address]", { address: ME })).body.tokens as { mint: string; price: number | null }[]).map(({ mint, price }) => [mint, price]));

test("a coin counts in a wallet, and on the wallet's page in the explorer, at the price that its own page shows", async () => {
  const home = holder();
  const [[{ price }], held] = [await coins(home, "of", TRUMP), await costs(home)];
  near(price, 0.74912);
  assert.deepEqual([held.get(TRUMP), held.get(COPY), held.get(DEAD)], [price, 0.00001, null]);

  const { positions: [position, other], trades: [trade], nvmeTokens } = (await home.get("explorer/address/[address]", { address: ME })).body as unknown as ExplorerAddressData;
  assert.deepEqual(nvmeTokens?.map(({ mint, priceUsd }) => [mint, priceUsd]), [[TRUMP, price], [COPY, 0.00001], [DEAD, null]]);
  near(position.worthUsd, 749.12);
  // What it has won goes by that price too.
  near(position.pnlUsd, 249.12);
  assert.deepEqual([other.symbol, other.name, trade.symbol, nvmeTokens?.[2].symbol, other.worthUsd], ["DEAD", "Dead Coin", "DEAD", "DEAD", null]);
});

test("while nobody can read the pools of a coin it has no worth in a wallet, rather than the price of a small pool", async () => {
  const held = await costs(holder({ "/state/accounts": (body) => (body.includes(POOLS[0][0]) ? new Response("", { status: 502 }) : state(body)) }));
  assert.deepEqual([held.get(TRUMP), held.get(COPY)], [null, 0.00001]);
});

test("a coin that the engine has no name for is called what the chain says, and nobody waits for its maker", async () => {
  const priced = node({ [`/market/of/${DEAD}`]: rows(row(DEAD, "", 0, 0.002)) });
  const [coin] = await coins(priced, "of", DEAD);
  assert.deepEqual([coin.name, coin.symbol, coin.price], ["Dead Coin", "DEAD", 0.002]);
  const unheard = node({ [`/market/of/${DEAD}`]: rows() });
  const { name, symbol } = (await unheard.get("tokens/[mint]", { mint: DEAD })).body.token as { name: string; symbol: string };
  assert.deepEqual([name, symbol], ["Dead Coin", "DEAD"]);
  assert.deepEqual([priced, unheard].flatMap(({ asked }) => [...asked.keys()].filter((path) => path.includes("maker"))), []);
});

test("in a long list thirty coins are searched for at a time, those that everybody knows first, and the next look goes on", async () => {
  const many = Array.from({ length: 40 }, (_, i) => place(i + 10));
  for (const mint of many) has.set(mint, mintOf(1_000_000_000n));
  const list = [...many, TRUMP].sort().join(",");
  const home = node({ [`/market/of/${list}`]: rows() });
  const searches: (number | undefined)[] = [];
  for (let i = 0; i < 3; i++) {
    assert.deepEqual((await coins(home, "of", list)).map(({ mint }) => mint), [TRUMP]);
    searches.push(home.asked.get("rpc getProgramAccountsV2"));
  }
  assert.deepEqual(searches, [30, 41, 41]);
  // The accounts of all those coins were asked for together.
  assert.ok(home.asked.get("/state/accounts")! < 12, `${home.asked.get("/state/accounts")} questions`);
});

test("a coin that the engine has never heard of has a row as soon as it has a pool, and any other address has none", async () => {
  const home = node({ [`/market/of/${TRUMP}`]: rows(), [`/market/of/${JUP}`]: rows() });
  const [coin] = await coins(home, "of", TRUMP);
  assert.deepEqual([coin.symbol, coin.name, coin.made, coin.supply], ["TRUMP", "OFFICIAL TRUMP", null, 1_000_000_000]);
  near(coin.cap, 749_120_000);
  assert.deepEqual(await coins(home, "of", JUP), []);
});

test("while nobody can read the pools an old coin has no price, and after eight seconds that of the engine", async () => {
  let up = true;
  const home = node({ "/state/accounts": (body) => (up ? state(body) : new Response("", { status: 502 })) });
  const now = Date.now;
  const priceAt = async (after: number) => {
    Date.now = () => now() + after;
    try {
      const [{ price, elsewhere }] = await coins(home, "of", TRUMP);
      return [price && Number(price.toPrecision(4)), elsewhere];
    } finally {
      Date.now = now;
    }
  };
  up = false;
  assert.deepEqual([await priceAt(0), await priceAt(7_000), await priceAt(9_000)], [[null, null], [null, null], [0.7575, undefined]]);
  up = true;
  assert.deepEqual(await priceAt(20_000), [0.7491, "nothing"]);
  // What was read a moment ago stands for a minute.
  up = false;
  assert.deepEqual([await priceAt(50_000), await priceAt(90_000)], [[0.7491, "nothing"], [null, null]]);
});
