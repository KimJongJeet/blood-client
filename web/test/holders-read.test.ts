import assert from "node:assert/strict";
import test from "node:test";
import { type Booked, type Did, found, matched, profitOf, readHeld, readLine, readMarks, readOldPages, readTransfers, readWallets, type Row, sorted, spreadOf } from "../src/lib/holders-read.ts";

const [A, B, C, POOL, FROM] = ["CkcJNUNHcoiayLHGD9436Lz9QSUwqDTvREtsANAHLj6Y", "EFAmoHKE5YekcoJHtLBenfGjcRQeG18T1ngBUxGwBsie", "6voV55NhP8eCq6Zbwrj1s6kXAic11aVYFy2dQ77DoRih", "HyMgQzmmG4TwUY59CXMPsdiPFsXbyeQHsrStH2bV5tx9", "FpwQQhQQoEaVu3WU2qZMfF1hx48YyfwsLoRgXG83E99Q"];
const TX = "5".repeat(88);
const SUPPLY = 1_000_000;

const did = (some: Partial<Booked>): Booked => ({ holds: null, buys: 1, sells: 0, bought: 0, sold: 0, paid: 0, got: 0, part: false, entry: null, realized: null, first: null, last: null, tx: null, received: 0, ...some });
const row = (address: string, coins: number, some: Partial<Row> = {}): Row => ({ address, place: 1, kind: "wallet", name: null, coins, sol: 1, did: null, from: null, marks: [], tied: null, ...some });
const known = (some: Partial<Did>): Did => ({ buys: 1, sells: 0, bought: 100, sold: 0, paid: 10, got: 0, part: false, entry: 100_000, realized: 0, first: null, last: null, tx: null, received: 0, ...some });

test("the owners of a coin come with their amounts, and what is no holder keeps its name", () => {
  const holders = [
    { owner: POOL, amount: "400000000000", rank: null, lamports: 5, program: "pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA", wallet: false, kind: "pool", name: "PumpSwap" },
    { owner: A, amount: "250500000000", rank: 1, lamports: 3_667_663_020, program: "11111111111111111111111111111111", wallet: true, kind: "wallet", name: null },
    { owner: B, amount: "0", rank: null, lamports: 0, kind: "wallet" },
    { owner: "nobody", amount: "5" },
    { owner: C, amount: "1000000", rank: 2, lamports: null, kind: "something new", name: null },
  ];
  const page = readHeld({ slot: 487_883_371, complete: true, decimals: 6, supply: "1000000000000", holderCount: 8_123, holders });
  assert.deepEqual([page?.supply, page?.count, page?.exact], [1_000_000, 8_123, true]);
  assert.deepEqual(page?.owners.map(({ address, coins, rank, lamports, kind, name }) => [address, coins, rank, lamports, kind, name]), [
    [POOL, 400_000, null, 5, "pool", "PumpSwap"],
    [A, 250_500, 1, 3_667_663_020, "wallet", null],
    [C, 1, 2, null, "vault", null],
  ]);
  for (const none of [null, {}, { slot: 1, decimals: 6, supply: "0", holders: [] }, { ok: false, error: "loading" }]) assert.equal(readHeld(none), null);
});

test("what the engine does not know of a wallet stays unknown and never becomes a zero", () => {
  const page = readWallets({
    at: 1_798_653_907, whole: 1, since: 1_798_453_281, price: 0.0002, maker: C,
    wallets: [null, { wallet: A, held: 100, buys: 3, sells: 0, bought: 100, sold: 0, paidUsd: 20, gotUsd: 0, part: 0, entryCap: 200_000, realizedUsd: 0, first: 1_798_600_000, last: null, received: 0, early: 1 }, { wallet: B, held: 5, buys: null, sells: null, part: 1 }],
    funders: [{ wallet: A, funder: FROM, sol: 6.9, at: 1_798_586_717, signature: null, children: 3 }, { wallet: FROM, funder: FROM }],
  });
  assert.deepEqual([page?.maker, page?.whole, page?.price, [...page!.early]], [C, true, 0.0002, [A]]);
  assert.deepEqual([page?.did.get(A)?.first, page?.did.get(A)?.last], [1_798_600_000_000, null]);
  assert.deepEqual([page?.did.get(B)?.buys, page?.did.get(B)?.paid, page?.did.get(B)?.part], [null, null, true]);
  assert.deepEqual([...page!.from.values()].map(({ wallet, by, sol, at, children }) => [wallet, by, sol, at, children]), [[A, FROM, 6.9, 1_798_586_717_000, 3]]);
  assert.equal(readWallets({ error: "no" }), null);
  // In a coin that is older than the books the zeros of the old page say nothing.
  const wallets = [[A, 0, 100, 0, 0, 0, 0, 0, 0, 0], [B, 0, 50, 10, 0, 40, 0, 2, 0, 2]];
  const older = readOldPages({ holders: { whole: 0, price: 1, wallets } });
  assert.deepEqual([older?.did.has(A), older?.did.get(B)?.part], [false, true]);
  const whole = readOldPages({ holders: { whole: 1, price: 1, wallets }, forensics: { maker: A, wallets: [], funders: [[B, FROM, 1.5, 1_798_586_717, 9]] } });
  assert.deepEqual([whole?.did.get(A)?.received, whole?.did.get(B)?.received, whole?.maker, whole?.from.get(B)?.by, [...whole!.early]], [100, 10, A, FROM, [B]]);
});

test("a profit is told only if the books and the chain agree, and of the coins that were bought", () => {
  const price = 0.3;
  // Bought for 10 cents each, and nothing sold: it is worth three times as much now.
  const held = { coins: 100, did: matched(did({ holds: 100, bought: 100, paid: 10 }), 100, SUPPLY) };
  assert.deepEqual([held.did.entry, held.did.part], [100_000, false]);
  const { open, all, percent } = profitOf(held, price, SUPPLY)!;
  assert.deepEqual([open, all, percent].map((n) => Math.round(n!)), [20, 20, 200]);
  // Half of it sold for 20 cents: five dollars are made, and ten more are open.
  const half = { coins: 50, did: matched(did({ holds: 50, bought: 100, paid: 10, sold: 50, got: 10, sells: 1 }), 50, SUPPLY) };
  const made = profitOf(half, price, SUPPLY)!;
  assert.deepEqual([made.realized, made.open, made.percent].map((n) => Math.round(n! * 10) / 10), [5, 10, 150]);
  // The chain says something else than the books: a block is missing in them.
  const missed = matched(did({ holds: 100, bought: 100, paid: 10 }), 40, SUPPLY);
  assert.deepEqual([missed.part, missed.entry, profitOf({ coins: 40, did: missed }, price, SUPPLY)], [true, null, null]);
  // Coins that came from somebody count for nothing, and once some are sold nobody knows which.
  const given = matched(did({ holds: 150, bought: 100, paid: 10, received: 50 }), 150, SUPPLY);
  assert.equal(Math.round(profitOf({ coins: 150, did: given }, price, SUPPLY)!.all!), 20);
  const mixed = matched(did({ holds: 100, bought: 100, paid: 10, received: 50, sold: 50, got: 9, sells: 1 }), 100, SUPPLY);
  assert.deepEqual([mixed.entry, profitOf({ coins: 100, did: mixed }, price, SUPPLY)], [100_000, null]);
  // Who got everything from others has bought nothing.
  assert.deepEqual([matched(did({ holds: 100, buys: 0, received: 100 }), 100, SUPPLY).entry, profitOf({ coins: 1, did: null }, price, SUPPLY)], [null, null]);
  assert.equal(profitOf(held, null, SUPPLY)?.all, null);
});

test("the spread counts people from the largest down, and pools and locks apart", () => {
  const rows = Array.from({ length: 120 }, (_, i) => ({ coins: i < 10 ? 20_000 : 1_000 }));
  const spread = spreadOf(rows, [{ address: POOL, kind: "pool", name: "PumpSwap", coins: 100_000 }, { address: C, kind: "burn", name: "Burned", coins: 50_000 }], SUPPLY, 5_000);
  assert.deepEqual(Object.fromEntries(Object.entries(spread).map(([name, { wallets, share }]) => [name, [wallets, Math.round(share * 10) / 10]])), { top10: [10, 20], top50: [40, 4], top100: [50, 5], rest: [4_900, 56], pools: [1, 10], locked: [1, 5] });
});

test("a list goes in every order, and what nobody knows stands at its end", () => {
  const step = (wallet: string, by: string) => ({ wallet, by, label: null, kind: null, sol: 1, at: null, tx: null, children: null });
  const rows = [
    row(A, 300, { place: 1 }),
    row(B, 200, { place: 2, sol: 0.5, did: known({ paid: 50, bought: 200, entry: 250_000, first: 2_000 }), from: step(B, FROM) }),
    row(C, 100, { place: 3, sol: 9, did: known({ paid: 10, bought: 100, entry: 100_000, first: 1_000 }), from: step(C, FROM) }),
    row(POOL, 50, { place: 4, sol: null, did: known({ paid: 70, bought: 50, entry: 1_400_000, first: 3_000, part: true }), from: step(POOL, A) }),
  ];
  const order = (sort: Parameters<typeof sorted>[1]["sort"], up = false) => sorted(rows, { sort, up }, 0.3, SUPPLY).map(({ place }) => place);
  assert.deepEqual(order("share"), [1, 2, 3, 4]);
  assert.deepEqual(order("share", true), [4, 3, 2, 1]);
  assert.deepEqual(order("bought"), [4, 2, 3, 1]);
  assert.deepEqual(order("bought", true), [3, 2, 4, 1]);
  // 20 dollars, 10 dollars, and a loss.
  assert.deepEqual(order("profit"), [3, 2, 4, 1]);
  // Whoever came first has held it longest, unless something of it is missing.
  assert.deepEqual(order("held"), [3, 2, 1, 4]);
  assert.deepEqual(order("sol"), [3, 1, 2, 4]);
  // Two that were paid by the same one stand together.
  assert.deepEqual(order("from"), [2, 3, 4, 1]);
});

test("a wallet is found by any part of its address", () => {
  const rows = [row(A, 3), row(B, 2), row(C, 1, { name: "Squads" })];
  assert.deepEqual(found(rows, " EFAm ").map(({ address }) => address), [B]);
  assert.deepEqual(found(rows, "squa").map(({ address }) => address), [C]);
  assert.deepEqual(found(rows, "ckcj").map(({ address }) => address), [A]);
  assert.deepEqual([found(rows, "").length, found(rows, "zzzz").length], [3, 0]);
});

test("marks, the line of the holders and coins that were passed on", () => {
  assert.deepEqual(readMarks({ early: { count: 2, wallets: [A, "x"] }, fresh: null }), { sniper: [A], fresh: null });
  assert.deepEqual(readLine({ holders: 5, hour: 3, day: null, points: [[1_798_600_000, 3], ["x", 4]] }), { hour: 3, day: null, points: [[1_798_600_000_000, 3]] });
  assert.deepEqual(readTransfers({ transfers: [[A, B, 5, 487_000_000], [A, A, 5], { from: B, to: C, coins: 7, at: 1_798_600_000, signature: TX }] }), [
    { from: A, to: B, coins: 5, at: null, tx: null },
    { from: B, to: C, coins: 7, at: 1_798_600_000_000, tx: TX },
  ]);
});
