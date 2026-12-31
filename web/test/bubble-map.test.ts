import assert from "node:assert/strict";
import test from "node:test";
import { PublicKey } from "@solana/web3.js";
import { type Books, isListed, readBooks } from "../src/lib/forensics/books.ts";
import { AT_ONCE, type Holding, judge, type Picture } from "../src/lib/forensics/judge.ts";
import { besides, fit, keep, lay, type Map2D, radius } from "../src/lib/forensics/lay.ts";
import { holdingOf } from "../src/lib/forensics/holdings.ts";
import { MAYHEM_AGENT, MAYHEM_NAME, whoIs } from "../src/lib/forensics/known.ts";
import { asReport, bundledOf, isNew, newOnes, standingOf } from "../src/lib/forensics/report.ts";
import type { Stranger } from "../src/lib/forensics/strangers.ts";
import { bandsOf, momentAt, momentSays, pastOf, placeAt, sharesAt } from "../src/lib/forensics/time.ts";
import { didSays, how, isEmpty, line, part, rest, tell, verdict, why } from "../src/lib/forensics/words.ts";
import { KNOWN_FUNDERS } from "../src/lib/forensics-read.ts";
import { hasLeft } from "../src/lib/left-curve.ts";

const DIGITS = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const digits = (n: number) => [Math.floor(n / 58) % 58, n % 58].map((i) => DIGITS[i]).join("");
/** Address number `n`, and signature number `n`. */
const W = (n: number) => `W${digits(n)}`.padEnd(44, "x");
const TX = (n: number) => `5${digits(n)}`.padEnd(88, "z");
const [MINT, MAKER, POOL] = [W(900), W(901), W(902)];
const [EXCHANGE] = [...KNOWN_FUNDERS].find(([, { kind }]) => kind === "cex")!;
const SUPPLY = 1_000_000;
const [BORN, LAUNCH] = [487_000_000, 1_798_600_000];

/** The engine's page about a coin of a million pieces. */
const page = (some: Record<string, unknown>) => ({
  at: LAUNCH + 3_600, since: LAUNCH - 9, sol: 60, mint: MINT, pair: null, maker: MAKER, supply: SUPPLY, price: 0.0001,
  launch: { slot: BORN, at: LAUNCH, place: 0, signature: TX(999) }, seen: { tx: 1, bundle: 1, slot: 1 },
  groups: [], wallets: [], funders: [], transfers: [], collectors: [], moves: [], movesSince: LAUNCH, ...some,
});
/** Wallets that bought, each `coins` for `paid`, in the transaction at its last place. */
const together = (kind: string, id: number, signatures: number[], wallets: [who: number, coins: number, paid: number, by: number][], some: Record<string, unknown> = {}) => ({
  id: `g${id}`, kind, slot: BORN, at: LAUNCH, place: 1, txs: signatures.length, signatures: signatures.map(TX), payers: [], tip: null, tips: 0, maker: 0,
  coins: wallets.reduce((sum, [, coins]) => sum + coins, 0), paid: wallets.reduce((sum, [, , paid]) => sum + paid, 0), why: null, of: wallets.length,
  wallets: wallets.map(([who, coins, paid, by]) => [W(who), coins, paid, by]), ...some,
});
const trader = (who: number, some: Record<string, unknown>) => ({ wallet: W(who), held: null, buys: 1, sells: 0, bought: 0, sold: 0, paid: 0, got: 0, part: 0, first: LAUNCH, firstSlot: BORN, firstSignature: null, received: 0, gave: 0, maker: 0, ...some });
const funded = (who: number, by: string, some: Record<string, unknown> = {}) => ({ wallet: W(who), funder: by, sol: 2, at: LAUNCH - 100_000, signature: TX(who + 500), children: 2, hub: 0, ...some });
const has = (who: number | string, coins: number, place: Holding["place"] = null): Holding => ({ address: typeof who === "string" ? who : W(who), coins, place });

const see = (some: Record<string, unknown>, holdings: Holding[]): Picture => {
  const books = readBooks(page(some));
  assert.ok(books);
  return judge(books, holdings);
};
const members = (picture: Picture) => picture.groups.map(({ wallets }) => [...wallets].sort());

test("wallets that bought in one transaction or in one bundle belong together, and every one of them has its proof", () => {
  const picture = see({
    groups: [
      together("tx", 1, [1], [[1, 60_000, 2, 0], [2, 40_000, 1, 0], [3, 20_000, 0.5, 0]]),
      together("bundle", 2, [2, 3], [[4, 50_000, 1.5, 0], [5, 10_000, 0.25, 1], [6, 10_000, 0.25, 1]], { tip: { lamports: 1_000_000, signature: TX(3), payer: W(5), to: "Jito" }, tips: 1 }),
    ],
  }, [has(1, 60_000), has(4, 5_000)]);
  assert.deepEqual(members(picture), [[W(1), W(2), W(3)], [W(4), W(5), W(6)]]);
  const [first, second] = picture.groups;
  assert.deepEqual([first.name, first.proven, first.launch, first.ties, first.took, first.tookFor, first.held], ["Group 1", true, true, ["tx"], 12, 3.5, 6]);
  assert.deepEqual([second.name, second.proven, second.ties, second.took, second.tookFor], ["Group 2", true, ["bundle", "tx"], 7, 2]);
  assert.notEqual(first.colour, second.colour);
  assert.deepEqual(first.proofs.map(({ signature, wallets, coins }) => [signature, wallets.length, coins]), [[TX(1), 3, 12]]);
  assert.deepEqual(picture.verdict, { wallets: 6, took: 19, paid: 5.5, held: 6.5, passed: 0, passedTo: 0 });
  // The transaction and the bundle are what they have in common, so these stand between them on the map.
  assert.deepEqual(picture.knots.map(({ tie, signature, tip }) => [tie, signature, tip]), [["bundle", TX(3), { to: "Jito", sol: 0.001 }], ["tx", TX(3), null], ["tx", TX(1), null]]);
  assert.match(tell({ id: "bundle:g2" }, picture, "SOL")!.reasons[0].says, /^2 transactions landed as one bundle with one tip of 0\.001\sSOL to Jito, at the launch\.$/);
  assert.deepEqual(tell({ id: W(2) }, picture, "SOL")!.reasons.map(({ says, signature }) => [says.replace(/\s/g, " "), signature]), [["Bought 4.00% for 1 SOL in one transaction with 2 others, at the launch.", TX(1)]]);
});

test("a wallet holds what its accounts say, however many coins the books still give it", () => {
  // The engine was away when both of them sold, so its books still have all that they bought.
  const books = readBooks(page({
    groups: [together("tx", 1, [1], [[1, 60_000, 2, 0], [2, 40_000, 1, 0]])],
    wallets: [trader(1, { held: 60_000, bought: 60_000, paid: 2 }), trader(2, { held: 40_000, bought: 40_000, paid: 1 })],
  }));
  assert.ok(books);
  const says = (picture: Picture) => [picture.verdict?.took, picture.verdict?.held, picture.groups[0].held, picture.bubbles.filter(({ group }) => group).map(({ held, part }) => [held, part])];
  // Every owner is known, and they are none of them.
  assert.deepEqual(says(judge(books, [has(3, 500_000)], true)), [10, 0, 0, [[0, true], [0, true]]]);
  // Only the largest are known, and these two were asked for by name.
  assert.deepEqual(says(judge(books, [has(3, 500_000), has(1, 0), has(2, 10_000)])), [10, 1, 1, [[1, true], [0, true]]]);
  // An account that says the same as the books proves that nothing is missing in them.
  assert.deepEqual(says(judge(books, [has(1, 60_000), has(2, 40_000)], true)), [10, 10, 10, [[6, false], [4, false]]]);
  // While nobody can be asked the books are all there is.
  assert.deepEqual(says(judge(books, [has(3, 500_000)])), [10, 10, 10, [[6, false], [4, false]]]);
});

test("strangers in one slot are no bundle, and neighbours in the block are a hint and no proof", () => {
  const strangers = see({ groups: [together("slot", 1, [1, 2], [[1, 60_000, 2, 0], [2, 40_000, 1, 1]])] }, [has(1, 60_000), has(2, 40_000)]);
  assert.deepEqual([strangers.groups, strangers.links, strangers.verdict], [[], [], null]);

  const beside = see({ groups: [together("slot", 1, [1, 2], [[1, 60_000, 2, 0], [2, 40_000, 1, 1]], { why: "neighbours" })] }, [has(1, 60_000), has(2, 40_000)]);
  assert.deepEqual(members(beside), [[W(1), W(2)]]);
  assert.deepEqual([beside.groups[0].proven, beside.groups[0].took, beside.groups[0].ties, beside.verdict], [false, 0, ["side"], null]);
  assert.equal(why(beside.groups[0]), "bought side by side in one block");
  assert.equal(verdict(beside, "SOL").bold, "Nobody bundled the launch.");
});

test("whoever has paid thousands links nobody: an exchange, a hub, a purse with many children or with nobody knows how many", () => {
  const holdings = Array.from({ length: 12 }, (_, i) => has(i, 20_000 - i));
  const picture = see({
    funders: [
      funded(0, EXCHANGE), funded(1, EXCHANGE),
      funded(2, W(50), { hub: 1 }), funded(3, W(50), { hub: 1 }),
      funded(4, W(51), { children: 5_000 }), funded(5, W(51), { children: 5_000 }),
      funded(6, W(52), { children: null }), funded(7, W(52), { children: null }),
      // A private purse with two children, and one that paid a second purse first.
      funded(8, W(53)), funded(9, W(53)),
      funded(10, W(54)), funded(11, W(55)), { ...funded(54, W(55)), wallet: W(54) },
    ],
  }, holdings);
  assert.deepEqual(members(picture), [[W(8), W(9)], [W(10), W(11)]]);
  assert.ok(picture.groups.every(({ proven, ties }) => !proven && ties.join() === "funder"));
  assert.equal(why(picture.groups[0]), "paid by the same wallet");
  assert.deepEqual(picture.knots.map(({ id }) => id).sort(), [W(53), W(54), W(55)].sort());
  assert.match(tell({ id: W(53) }, picture, "SOL")!.reasons[0].says, /^Gave 2 wallets their first SOL\.$/);
  // Who paid is told all the same.
  assert.equal(picture.bubbles.find(({ address }) => address === W(0))?.funder?.address, EXCHANGE);
});

test("coins that one sent the other tie them, but no crumbs, and nothing that went through a pool", () => {
  const sent = (from: string, to: string, coins: number) => ({ from, to, coins, times: 1, first: LAUNCH + 60, at: LAUNCH + 60, slot: BORN + 150, signature: TX(7) });
  const picture = see(
    { transfers: [sent(W(1), W(2), 10_000), sent(W(3), W(4), 400), sent(W(5), POOL, 30_000), sent(POOL, W(6), 30_000)] },
    [has(POOL, 700_000, { kind: "pool", name: "PumpSwap" }), ...[1, 2, 3, 4, 5, 6].map((i) => has(i, 20_000 + i))],
  );
  assert.deepEqual(members(picture), [[W(1), W(2)]]);
  assert.equal(why(picture.groups[0]), "sent each other coins");
  assert.match(tell({ id: W(2) }, picture, "SOL")!.reasons[0].says, /^Got 1\.00% from W.+ without buying, 60\ss after the launch\.$/);
  assert.match(tell({ link: 0 }, picture, "SOL")!.reasons[0].says, /^W\S+ sent 1\.00% to W\S+ without selling/);
});

test("money of several that ends up in one purse ties them, one alone or an exchange does not", () => {
  const from = (...who: number[]) => who.map((i) => [W(i), 3, LAUNCH + 900, BORN + 2_000, TX(20 + i)]);
  const picture = see({
    collectors: [{ to: W(60), sol: 6, children: 3, hub: 0, from: from(1, 2) }, { to: W(61), sol: 3, children: 1, hub: 0, from: from(3) }, { to: W(62), sol: 6, children: 9_000, hub: 1, from: from(4, 5) }],
  }, [1, 2, 3, 4, 5].map((i) => has(i, 10_000 + i)));
  assert.deepEqual(members(picture), [[W(1), W(2)]]);
  assert.deepEqual([picture.groups[0].ties, picture.groups[0].proven], [["money"], false]);
  assert.match(tell({ id: W(60) }, picture, "SOL")!.reasons[0].says, /^Got 6\sSOL from 2 wallets after they sold\.$/);
});

test("pools, locks and exchanges are no bubbles, and what they have is told apart", () => {
  const picture = see({ groups: [together("tx", 1, [1], [[1, 60_000, 2, 0], [2, 40_000, 1, 0]])] }, [
    has(POOL, 600_000, { kind: "pool", name: "Meteora DBC" }), has(W(70), 100_000, { kind: "lock", name: "Locked" }), has(EXCHANGE, 50_000, { kind: "exchange", name: "Binance" }), has(1, 60_000), has(3, 10),
  ]);
  assert.deepEqual(picture.places.map(({ name, share }) => [name, share]), [["Meteora DBC", 60], ["Locked", 10], ["Binance", 5]]);
  assert.deepEqual(picture.bubbles.map(({ address }) => address), [W(1), W(3), W(2)]);
});

test("pump.fun's agent is an address of its program, and none of the holders, snipers or friends", () => {
  const program = new PublicKey("MAyhSmzXzV1pTf7LsNkrNwkWKTo4ougAJ1PPg47MD4e");
  assert.equal(PublicKey.findProgramAddressSync([Buffer.from("sol-vault")], program)[0].toBase58(), MAYHEM_AGENT);
  assert.equal(whoIs(MAYHEM_AGENT)?.label, MAYHEM_NAME);
  const picture = see({
    groups: [together("tx", 1, [1], [[1, 40_000, 1, 0], [2, 20_000, 1, 0]])],
    transfers: [{ from: MAYHEM_AGENT, to: W(3), coins: 20_000, times: 1, at: LAUNCH + 60, signature: TX(8) }],
    wallets: [trader(1, { bought: 40_000 }), trader(4, { firstSlot: BORN + 5, bought: 10_000 }), { ...trader(0, {}), wallet: MAYHEM_AGENT }, { ...trader(0, { bought: 5_000 }), wallet: MAKER }],
  }, [holdingOf({ address: MAYHEM_AGENT, coins: 600_000, kind: "wallet", name: null }), has(1, 40_000), has(3, 20_000), has(4, 10_000), has(MAKER, 5_000)]);
  assert.deepEqual(picture.places, [{ address: MAYHEM_AGENT, kind: "program", name: MAYHEM_NAME, share: 60 }]);
  assert.deepEqual(members(picture), [[W(1), W(2)]]);
  // Whoever came with the fifth slot is no sniper, and neither is the creator.
  assert.deepEqual(standingOf(picture), { top10: 7.5, top1: 4, maker: 0.5, snipers: 4, listed: false });
  // The books give the creator three quarters of it. Whether it still has them only its accounts can say.
  const books = readBooks(page({ wallets: [{ ...trader(0, { held: 760_000, bought: 793_000, sold: 33_000 }), wallet: MAKER }] }))!;
  assert.deepEqual([judge(books, [has(1, 40_000)]), judge(books, [has(1, 40_000)], true), judge(books, [has(1, 40_000), has(MAKER, 20_000)])].map((one) => standingOf(one).maker), [null, 0, 2]);
  // It holds the coin, and still nobody does.
  const agent = holdingOf({ address: MAYHEM_AGENT, coins: 600_000, kind: "wallet", name: null });
  const curve = (coins: number) => holdingOf({ address: W(9), coins, kind: "pool", name: "pump.fun" });
  assert.equal(isEmpty(see({}, [agent, curve(400_000)])), true);
  assert.equal(isEmpty(see({}, [agent, curve(300_000)])), false);
  assert.equal(isEmpty(picture), false);
});

test("a coin of which more lies on exchanges than in pools is traded there", () => {
  const [pool, exchange] = [(coins: number) => holdingOf({ address: POOL, coins, kind: "pool", name: "PumpSwap" }), (coins: number) => holdingOf({ address: EXCHANGE, coins, kind: "wallet", name: null })];
  assert.equal(standingOf(see({}, [pool(20_000), exchange(100_000), has(1, 5_000)])).listed, true);
  assert.equal(standingOf(see({}, [pool(100_000), exchange(20_000), has(1, 5_000)])).listed, false);
  assert.equal(standingOf(see({}, [has(1, 5_000)])).listed, false);
});

test("a bundle in which only one is a person proves nothing about anybody", () => {
  const bundle = together("bundle", 1, [1, 2], [[1, 60_000, 2, 0], [2, 40_000, 1, 1]]);
  const transfers = [{ from: W(1), to: W(3), coins: 20_000, times: 1, at: LAUNCH + 60, signature: TX(8) }];
  const holders = [has(1, 40_000), has(3, 20_000)];
  const pool = see({ groups: [bundle], transfers }, [...holders, has(2, 40_000, { kind: "pool", name: "Pool" })]);
  assert.deepEqual([pool.verdict, pool.groups.map(({ proven, buyers, took, ties }) => [proven, buyers, took, ties])], [null, [[false, 0, 0, ["coins"]]]]);
  // One that only got coins has bundled nothing itself.
  const [group] = see({ groups: [bundle], transfers }, holders).groups;
  assert.deepEqual([group.wallets.length, group.buyers, line(group)], [3, 2, "2 wallets bundled 10%"]);
});

test("the creator of a coin is never taken for a service, no matter how many wallets it has paid", () => {
  const sent = [1, 2, 3].map((to) => ({ from: MAKER, to: W(to), coins: 100_000, times: 1, at: LAUNCH + 60, signature: TX(to) }));
  const paid = [4, 5].map((to) => funded(to, MAKER, { children: 400 }));
  const holders = [has(MAKER, 400_000), ...[1, 2, 3, 4, 5].map((who) => has(who, 90_000))];
  const by = (what: Stranger, some: Record<string, unknown> = {}) => judge(readBooks(page({ transfers: sent, funders: paid, ...some }))!, holders, true, new Map([[MAKER, what]]));
  const { groups, places, makerHeld } = by("service");
  assert.deepEqual([groups.map(({ wallets, maker }) => [wallets.length, maker]), places, makerHeld], [[[6, true]], [], 40]);
  assert.equal(standingOf(by("unknown")).top1, 40);
  // A program that made it has no friends, and whoever has started thousands ties nobody by that alone.
  assert.deepEqual([by("program").groups, by("program").places[0].kind], [[], "program"]);
  assert.deepEqual(by("service", { funders: [4, 5].map((to) => funded(to, MAKER, { children: 4_000, hub: 1 })) }).groups.map(({ wallets }) => wallets.length), [4]);
});

test("what nobody knows of a wallet is a dash and never 0 %", () => {
  const group = together("tx", 1, [1], [[1, 60_000, 2, 0], [2, 40_000, 1, 0], [3, 10_000, 1, 0]]);
  // The books of the third are whole, and by them it has nothing left.
  const picture = see({ groups: [group], wallets: [null, trader(1, { bought: 60_000, part: 1 }), trader(2, { bought: 40_000, part: 1 }), trader(3, { bought: 10_000, sold: 10_000, paid: 1, got: 4 })] }, [has(1, 1_000)]);
  const held = (who: number) => picture.bubbles.find(({ address }) => address === W(who))?.held;
  assert.deepEqual([held(1), held(2), held(3)], [0.1, null, 0]);
  assert.deepEqual([rest(null), rest(0), part(0.004), rest(0.004), part(12.345), part(3.456)], ["-", "0%", "<0.01%", "0%", "12.3%", "3.46%"]);
  assert.deepEqual(tell({ id: W(2) }, picture, "SOL")!.figures[0], ["Holds", "-"]);
  assert.deepEqual(tell({ id: W(3) }, picture, "SOL")!.figures[0], ["Holds", "0%"]);
});

test("the sentence says how much was bundled, by how many, for how much, and what is left of it", () => {
  const groups = [together("tx", 1, [1], [[1, 80_000, 3, 0], [2, 40_000, 1, 0]])];
  const says = (picture: Picture) => Object.values(verdict(picture, "SOL")).join(" ").replace(/\s/g, " ").trim();
  const sold = [trader(1, { bought: 80_000, sold: 80_000, sells: 2, got: 5 }), trader(2, { bought: 40_000, sold: 40_000, sells: 1, got: 2 })];
  assert.equal(says(see({ groups, wallets: sold }, [has(9, 5_000)])), "2 wallets bundled 12% at launch for 4 SOL. They have sold all of it.");
  // Whoever has moved all of it to another wallet has sold nothing, and of whom nobody asked nobody says so.
  const moved = [trader(1, { bought: 80_000, gave: 80_000 }), sold[1]];
  const move = [{ from: W(1), to: W(3), coins: 80_000, times: 1, at: LAUNCH + 60, signature: TX(8) }];
  assert.equal(says(see({ groups, wallets: moved, transfers: move }, [has(3, 80_000)])), "2 wallets bundled 12% at launch for 4 SOL. They hold none of it now. 8.00% lies with 1 wallet they sent coins to.");
  assert.equal(says(see({ groups }, [has(9, 5_000)])), "2 wallets bundled 12% at launch for 4 SOL.");
  assert.equal(says(see({ groups, wallets: sold }, [has(1, 150_000)])), "2 wallets bundled 12% at launch for 4 SOL. They hold 15% now.");
  assert.equal(says(see({ groups }, [has(1, 31_000), has(2, 0)])), "2 wallets bundled 12% at launch for 4 SOL. They still hold 3.10%.");
  assert.equal(says(see({ groups }, [has(1, 31_000)])), "2 wallets bundled 12% at launch for 4 SOL. They still hold at least 3.10%.");
  const transfers = [{ from: W(1), to: W(3), coins: 20_000, times: 1, at: LAUNCH + 60, signature: TX(8) }];
  assert.equal(says(see({ groups, transfers }, [has(1, 31_000), has(3, 20_000), has(2, 0)])), "2 wallets bundled 12% at launch for 4 SOL. They still hold 3.10%. Another 2.00% lies with 1 wallet they sent coins to.");
  // A minute later it is no launch any more, but a bundle all the same. Only next to a crumb the good news comes first.
  const minute = { slot: BORN + 150, at: LAUNCH + 60 };
  const later = [together("tx", 1, [1], [[1, 80_000, 3, 0], [2, 40_000, 1, 0]], minute)];
  const crumb = [together("tx", 1, [1], [[1, 6_000, 0.3, 0], [2, 3_000, 0.1, 0]], minute)];
  const both = [...groups, together("bundle", 2, [2, 3], [[4, 20_000, 1, 0], [5, 10_000, 1, 1]], minute)];
  const four = [has(1, 31_000), has(2, 0), has(4, 9_000), has(5, 0)];
  assert.equal(says(see({ groups: later }, four)), "2 wallets bundled 12% 60 s after the launch for 4 SOL. They still hold 3.10%.");
  assert.equal(says(see({ groups: crumb }, [has(1, 2_000), has(2, 0)])), "Nobody bundled the launch. 2 wallets in 1 group belong together. They hold 0.20%.");
  assert.equal(says(see({ groups: both }, four)), "2 wallets bundled 12% at launch for 4 SOL. They still hold 3.10%. Later 2 wallets bundled 3.00%.");
  const beside = { transfers: [{ ...move[0], from: W(6), to: W(7), coins: 30_000 }] };
  assert.equal(says(see({ groups: later, ...beside }, [...four, has(7, 30_000)])), "2 wallets bundled 12% 60 s after the launch for 4 SOL. They still hold 3.10%. 2 more wallets in 1 group belong together. They hold 3.00%.");
  // Nobody claims anything about a launch that was not watched.
  const unseen = "The launch was not seen, so a bundle in it would not show.";
  assert.equal(says(see({ launch: null, seen: {} }, [has(1, 31_000)])), `No tie between its holders is known. ${unseen}`);
  // Nor about one that was watched, but not searched for bundles: who came when is known, and whether they bundled is not.
  const old = { seen: { tx: 1, bundle: 0, slot: 1 }, wallets: [trader(1, { firstSlot: BORN + 1 })] };
  const [blind, tied] = [see(old, [has(1, 31_000)]), see({ ...old, groups: later }, [has(1, 31_000)])];
  assert.deepEqual([blind, tied].map(says), [`No tie between its holders is known. ${unseen}`, "2 wallets bundled 12% 60 s after the launch for 4 SOL. They still hold at least 3.10%. The launch itself was not seen."]);
  assert.deepEqual([blind.watched, blind.searched, standingOf(blind).snipers], [true, false, 3.1]);
  assert.equal(says(see({ ...old, groups }, four)), "2 wallets bundled 12% at launch for 4 SOL. They still hold 3.10%.");

  // A creator that sent its coins to many is no bundle, and that these belong together nobody can know: only what it did.
  const many = (from: string, n: number) => Array.from({ length: n }, (_, i) => ({ from, to: W(100 + i), coins: 20_000, times: 1, at: LAUNCH + 60, signature: TX(100 + i) }));
  const holders = (n: number) => [has(MAKER, 10_000), ...Array.from({ length: n }, (_, i) => has(100 + i, 21_000))];
  assert.equal(says(see({ transfers: many(MAKER, 13) }, holders(13))), "The creator sent 26% to 13 wallets. Together they hold 28.3%.");
  assert.equal(says(see({ transfers: many(W(1), 13), groups: later }, [...holders(13), has(2, 3_000)])), "One wallet sent 26% to 13 wallets. Together they hold 27.6%.");
  assert.equal(says(see({ transfers: many(MAKER, 12) }, holders(12))), "Nobody bundled the launch. 13 wallets in 1 group belong together. They hold 26.2%.");
});

test("all bundles count, at the launch and later, but not the small change of a bot, and without any it is nobody or not known", () => {
  const later = { slot: BORN + 900, at: LAUNCH + 360 };
  const [first, second] = [together("tx", 1, [1], [[1, 80_000, 3, 0], [2, 40_000, 1, 0]]), together("bundle", 2, [2, 3], [[4, 30_000, 1, 0], [5, 30_000, 1, 1]], later)];
  const dust = (some: Record<string, unknown>) => together("bundle", 3, [4, 5], [[7, 200, 0.01, 0], [8, 100, 0.01, 1]], some);
  const holders = [has(1, 31_000), has(4, 5_000), has(9, 50_000)];
  const old = { seen: { tx: 1, bundle: 0, slot: 1 } };
  assert.deepEqual(bundledOf(see({ groups: [first, second] }, holders)), { wallets: 4, took: 18, held: 3.6 });
  assert.deepEqual(bundledOf(see({ ...old, groups: [second] }, holders)), { wallets: 2, took: 6, held: 0.5 });
  assert.deepEqual([bundledOf(see({}, holders)), bundledOf(see(old, holders))], [{ wallets: 0, took: 0, held: 0 }, null]);
  // Somebody with a crumb that it bundled later is a holder like the others. At the launch nobody could say "nobody" any more.
  const picture = see({ groups: [dust(later)] }, [...holders, has(7, 200)]);
  assert.deepEqual([picture.groups.length, picture.links.length, picture.bubbles.find(({ address }) => address === W(7))?.group], [0, 0, null]);
  assert.deepEqual(asReport(picture).nodes.flatMap(({ roles }) => roles), []);
  assert.equal(see({ groups: [dust({})] }, holders).verdict?.wallets, 2);
});

test("a figure says what they have now and the most that they had at once, and nothing about a launch that nobody saw", () => {
  const books = { first: LAUNCH, firstSlot: BORN + 1 };
  const [early, late] = [{ first: LAUNCH, firstSlot: BORN + AT_ONCE }, { first: LAUNCH + 90, firstSlot: BORN + 400 }];
  const some = {
    wallets: [trader(901, { ...books, wallet: MAKER, bought: 900_000, sold: 900_000 }), trader(1, { ...early, bought: 200_000 }), trader(2, { ...early, bought: 50_000 }), trader(3, late), trader(4, late)],
    // The creator goes in and out twice, and the second early one buys what the first one sells.
    moves: [[0, LAUNCH, 500_000, 9], [1, LAUNCH, 140_000, 3], [0, LAUNCH + 5, -500_000, 20], [1, LAUNCH + 6, -60_000, 2], [2, LAUNCH + 7, 50_000, 2], [0, LAUNCH + 8, 400_000, 9], [0, LAUNCH + 9, -400_000, 20], [1, LAUNCH + 10, 60_000, 2]],
    transfers: [{ from: W(3), to: W(4), coins: 30_000, times: 1, at: LAUNCH + 99, signature: TX(8) }],
  };
  const holders = [has(1, 90_000), has(4, 20_000), has(9, 5_000)];
  const { makerTook, makerHeld, snipers, linked } = judge(readBooks(page(some))!, holders, true);
  assert.deepEqual([makerTook, makerHeld, snipers, linked], [50, 0, { wallets: 2, took: 19, held: 9 }, { wallets: 2, took: 3, held: 2 }]);
  // Nobody was there at once, and nobody is linked: that is known. Of a coin whose launch nobody saw it is not.
  const [quiet, unseen] = [see({}, holders), see({ seen: {}, launch: null }, holders)];
  assert.deepEqual([quiet.makerTook, quiet.snipers, quiet.linked], [0, { wallets: 0, took: 0, held: 0 }, { wallets: 0, took: 0, held: 0 }]);
  assert.deepEqual([unseen.makerTook, unseen.snipers, unseen.linked], [null, null, null]);
  // What somebody saw is said all the same: here the first purchase of the creator, before a hole in the books.
  const hole = see({ seen: {}, wallets: [trader(901, { ...books, wallet: MAKER, bought: 80_000, part: 1 })], moves: [[0, LAUNCH, 80_000, 2]] }, holders);
  assert.deepEqual([hole.makerTook, hole.snipers, see({ seen: {}, wallets: [trader(901, { ...late, wallet: MAKER, bought: 80_000, part: 1 })] }, holders).makerTook], [8, null, null]);
  // Where the list of trades begins later, it had by then what it had bought and not sold, and if some of its trades are missing at least one purchase.
  const after = (more: object) => see({ seen: {}, wallets: [trader(901, { ...books, wallet: MAKER, buys: 2, bought: 300_000, ...more })], moves: [[0, LAUNCH + 900, -60_000, 2]], movesSince: LAUNCH + 800 }, holders);
  assert.deepEqual([after({ sold: 100_000 }), after({ sold: 60_000, part: 1 })].map((one) => [one.makerTook, isListed(one)]), [[26, false], [15, false]]);
  assert.equal(isListed(see({}, holders)), true);
  // Who bundled is not linked, too.
  const both = see({ ...some, groups: [together("tx", 1, [1], [[1, 60_000, 2, 0], [2, 40_000, 1, 0]])] }, holders);
  assert.deepEqual([bundledOf(both), both.linked?.wallets], [{ wallets: 2, took: 10, held: 9 }, 2]);
});

test("a group says first how much it is about, and one that splits its coins is told apart from two that pass them to and fro", () => {
  const sent = (from: number, to: number, coins: number) => ({ from: W(from), to: W(to), coins, times: 1, first: LAUNCH + 60, at: LAUNCH + 60, slot: BORN + 150, signature: TX(from * 50 + to) });
  const picture = see({
    groups: [together("tx", 1, [1], [[1, 60_000, 2, 0], [2, 40_000, 1, 0]]), together("slot", 2, [2, 3], [[20, 9_000, 1, 0], [21, 8_000, 1, 1]], { why: "neighbours" })],
    transfers: [...[11, 12, 13].map((to) => sent(10, to, 20_000)), sent(11, 10, 20_000), ...[15, 16, 17].map((from) => sent(from, 14, 10_000)), sent(5, 6, 15_000)],
    wallets: [trader(5, { bought: 20_005, paid: 2, gave: 15_000 })],
  }, [1, 2, 10, 11, 12, 13, 14, 15, 16, 17, 5, 6, 20, 21].map((who) => has(who, 5_000 + who)));
  const says = (who: number) => {
    const group = picture.groups.find(({ wallets }) => wallets.includes(W(who)))!;
    return [line(group), how(group)];
  };
  assert.deepEqual(says(1), ["2 wallets bundled 10%", "bought 10% together in one transaction"]);
  assert.deepEqual(says(10), ["1 wallet sent 6.00% to 3 others", "one sent 6.00% to 3 others"]);
  assert.deepEqual(says(14), ["3 wallets sent 3.00% to one", "3 sent 3.00% to one of them"]);
  assert.deepEqual(says(5), ["2 wallets sent each other 1.50%", "sent each other 1.50%"]);
  assert.deepEqual(says(20), ["2 wallets bought side by side in one block", "bought 1.70% side by side in one block"]);
  // Whoever holds the most comes first in its group.
  assert.equal(picture.groups.find(({ wallets }) => wallets.includes(W(11)))!.wallets[0], W(13));
  const name = (who: number) => tell({ id: W(who) }, picture, "SOL")!.title;
  assert.equal(didSays(W(11), picture, "SOL"), `Got 2.00% from ${name(10)}, gave 2.00% back.`);
  assert.equal(didSays(W(14), picture, "SOL"), "Got 3.00% from 3 wallets.");
  // Only of a wallet whose books have no gap it is known that it never sold.
  assert.equal(didSays(W(5), picture, "SOL").replace(/\s/g, " "), `Bought 2.00% for 2 SOL, gave 1.50% to ${name(6)}, sold nothing.`);
});

test("a coin has left its curve when that is full, when it trades in a pool, or when somebody saw it leave", () => {
  const coin = (launchpad: string | null, curve: number | null, bonded: number | null = null) => ({ launchpad, curve, bonded });
  const [onCurve, inPool] = [{ curve: true }, { curve: false }];
  assert.deepEqual([coin("pump.fun", 40), coin("pump.fun", null), coin(null, null), null].map((one) => hasLeft(one, onCurve)), [false, false, false, false]);
  assert.deepEqual([coin("pump.fun", 100), coin("pump.fun", null), coin("pump.fun", 40, LAUNCH)].map((one) => hasLeft(one, inPool)), [true, true, true]);
  // A pool beside a curve that is still being filled is no bond, a coin without a curve never left one, and what nobody knows is not said.
  assert.deepEqual([hasLeft(coin("pump.fun", 40), inPool), hasLeft(coin(null, null), inPool), hasLeft(coin("pump.fun", null), null)], [false, false, false]);
});

test("a page of the engine is read with care, and a row that is none moves nobody else's trades", () => {
  for (const none of [null, {}, [], { ok: false }, page({ groups: null }), page({ supply: 0 }), page({ mint: "nobody" })]) assert.equal(readBooks(none), null);
  const books = readBooks(page({
    groups: [together("tx", 1, [1], []), { kind: "tx" }, together("gang", 1, [1], [[1, 1, 1, 0]]), together("tx", 2, [2], [[1, 5, 1, 0], [2, 5, 1, 0]])],
    wallets: [trader(1, { held: 7 }), "nobody", trader(2, { held: -3 })],
    funders: [funded(1, W(1)), funded(2, "nobody")],
    moves: [[0, LAUNCH, 5, 1], [1, LAUNCH, 5, 1], [2, LAUNCH + 1, -4, 2], [9, LAUNCH, 1, 1], [2, LAUNCH, "5", 1]],
  })) as Books;
  assert.deepEqual(books.groups.map(({ id }) => id), ["g2"]);
  assert.deepEqual(books.traders.map(({ wallet, held }) => [wallet, held]), [[W(1), 7], [W(2), null]]);
  assert.deepEqual(books.funders, []);
  assert.deepEqual(books.moves.map(({ who, coins }) => [who, coins]), [[0, 5], [1, -4]]);
});

/** Three hundred holders with five groups among them. */
const crowd = (more = 0) => see({
  groups: [
    ...[0, 1, 2].map((g) => together("tx", g, [g], [0, 1, 2, 3].map((i): [number, number, number, number] => [g * 4 + i, 20_000 - g * 4_000 + i * 900, 1, 0]))),
    together("bundle", 7, [7, 8, 9], [20, 21, 22].map((who, i): [number, number, number, number] => [who, 9_000 + i, 1, i])),
  ],
  transfers: [30, 31, 32].map((who) => ({ from: W(30), to: W(who + 1), coins: 4_000, times: 1, at: LAUNCH + 60, signature: TX(who) })),
}, Array.from({ length: 300 }, (_, i) => has(i, Math.round(30_000 / (1 + i * 0.4)) + (i > 250 ? more : 0))));

/** Discs that lie on one another, signs that do, and what stands out of the window. */
const clashes = (map: Map2D, wide: number, high: number) => {
  const { x, y, zoom } = fit(map, wide, high, true);
  const spots = [...map.spots.values()];
  const signs = [...map.tags.values()].map((tag) => besides({ ...tag, x: (tag.x - x) * zoom, y: (tag.y - y) * zoom }, 29, 9));
  return [
    spots.flatMap((a, i) => spots.slice(i + 1).filter((b) => Math.hypot(a.x - b.x, a.y - b.y) < a.r + b.r - 0.01)).length,
    signs.flatMap((a, i) => signs.slice(i + 1).filter((b) => Math.abs(a.x - b.x) < 52 && Math.abs(a.y - b.y) < 18)).length,
    spots.filter((one) => (Math.abs(one.x - x) + one.r) * zoom > wide / 2 || (Math.abs(one.y - y) + one.r) * zoom > high / 2).length + signs.filter((one) => Math.abs(one.x) + 29 > wide / 2 || Math.abs(one.y) + 9 > high / 2).length,
  ];
};

test("on the map nobody lies on anybody else, every group has its sign, and the same coin gives the same map", () => {
  const picture = crowd();
  assert.equal(picture.bubbles.length, 300);
  assert.equal(picture.groups.length, 5);
  for (const [wide, high] of [[505, 200], [560, 420], [1_100, 760], [340, 300]]) {
    const map = lay(picture, wide, high);
    assert.equal(map.spots.size, picture.bubbles.length + picture.knots.length);
    assert.equal(map.tags.size, 5);
    assert.deepEqual(clashes(map, wide, high), [0, 0, 0], `${wide} by ${high}`);
    assert.deepEqual(lay(crowd(), wide, high), map);
    // As large as what it has: four times the coins are twice the radius.
    const [a, b] = picture.bubbles.filter(({ group, held }) => !group && held! > 0.2);
    assert.ok(Math.abs(map.spots.get(a.address)!.r / map.spots.get(b.address)!.r - radius(a.held!) / radius(b.held!)) < 1e-9);
  }
});

test("around whoever gave to hundreds they lie like the seeds of a sunflower, and none of them on another one", () => {
  // Three creators as they were found on December 31, 2026, that sent 395, 150 and 100 wallets their coins.
  const given = (n: number, coins: (i: number) => number) =>
    see({ transfers: Array.from({ length: n }, (_, i) => ({ from: MAKER, to: W(100 + i), coins: coins(i), times: 1, at: LAUNCH + 60, signature: TX(100 + i) })) }, [has(MAKER, 500), ...Array.from({ length: n }, (_, i) => has(100 + i, coins(i))), has(1, 3_000), has(2, 900)]);
  for (const picture of [given(395, (i) => 1_000 + ((i * 577) % 2_000)), given(150, (i) => 2_670 + ((i * 1_013) % 10_900)), given(100, () => 873)])
    for (const [wide, high] of [[505, 200], [400, 420], [1_100, 760], [340, 300]]) {
      const map = lay(picture, wide, high);
      assert.deepEqual(clashes(map, wide, high), [0, 0, 0], `${picture.bubbles.length} in ${wide} by ${high}`);
    }
});

test("whoever has next to nothing is a dot, and only whoever has a lot fills the window", () => {
  const wide = (coins: number) => {
    const map = lay(see({}, [has(1, coins), has(POOL, SUPPLY - coins, { kind: "pool", name: "Raydium" })]), 600, 400);
    return map.spots.get(W(1))!.r * fit(map, 600, 400, true).zoom;
  };
  assert.ok(wide(50) > 2.5 && wide(50) < 6, `0.005% is ${wide(50)} px`);
  assert.ok(Math.abs(wide(10_000) - 40) < 0.5, `1% is ${wide(10_000)} px`);
  assert.ok(wide(600_000) > 170, `60% is ${wide(600_000)} px`);
});

test("after a few more trades everybody stays where he is, and a newcomer finds a place", () => {
  const map = lay(crowd(), 560, 420);
  const next = crowd(3);
  const after = keep(map, next, 560 / 420);
  assert.ok(after);
  for (const [id, { x, y }] of map.spots) assert.deepEqual([after.spots.get(id)?.x, after.spots.get(id)?.y], [x, y]);
  const more = { ...next, bubbles: [...next.bubbles, { ...next.bubbles[299], address: W(400), held: 0.4 }] };
  const grown = keep(map, more, 560 / 420);
  assert.ok(grown?.spots.get(W(400)));
  assert.equal(clashes(grown!, 560, 420)[0], 0);
  // Another group is another map.
  assert.equal(keep(map, see({ groups: [together("tx", 1, [1], [[1, 9, 1, 0], [2, 9, 1, 0]])] }, [has(1, 9)]), 1), null);
});

test("looking back, everybody has what he had then, and at the end what he has now", () => {
  const moves = [[0, LAUNCH, 80_000, 3], [1, LAUNCH, 40_000, 1], [0, LAUNCH + 30, -50_000, 4], [1, LAUNCH + 600, -40_000, 2]];
  const some = { groups: [together("tx", 1, [1], [[1, 80_000, 3, 0], [2, 40_000, 1, 0]])], wallets: [trader(1, { bought: 80_000, sold: 50_000 }), trader(2, { bought: 40_000, sold: 40_000 })], moves };
  const picture = see({ ...some, transfers: [{ from: W(1), to: W(3), coins: 10_000, times: 1, at: LAUNCH + 60, signature: TX(8) }] }, [has(1, 20_000), has(3, 10_000)]);
  const past = pastOf(picture)!;
  assert.deepEqual([past.from, past.to, past.whole], [LAUNCH, LAUNCH + 3_600, true]);
  const at = (after: number) => [1, 2, 3].map((who) => Number((sharesAt(past, LAUNCH + after).get(W(who)) ?? 0).toFixed(6)));
  assert.deepEqual([at(0), at(30), at(60), at(600)], [[8, 4, 0], [3, 4, 0], [2, 4, 1], [2, 0, 1]]);
  for (const place of [0, 0.2, 0.5, 0.99]) assert.ok(Math.abs(placeAt(past, momentAt(past, place)) - place) < 1e-9);
  assert.deepEqual([0, 1].map((place) => momentSays(past, place, picture.at)), ["The launch", "Now"]);
  const [band] = bandsOf(past, picture.groups, 50);
  assert.deepEqual([band[0], Number(band[49].toFixed(6))], [12, 3]);

  // Books that begin later than the coin tell it backwards from what is there now.
  const late = pastOf(see({ ...some, movesSince: LAUNCH + 20, moves: moves.slice(2) }, [has(1, 30_000)]))!;
  assert.deepEqual([late.whole, late.from], [false, LAUNCH + 20]);
  assert.equal(sharesAt(late, LAUNCH + 20).get(W(1)), 8);
  assert.equal(sharesAt(late, LAUNCH + 40).get(W(1)), 3);
  assert.equal(pastOf(see({ ...some, movesSince: null }, [])), null);
});

test("early is the first minute, however fast the slots go by", () => {
  const early = (some: Record<string, unknown>) => {
    const wallets = [100, 150, 151, 277, 278].map((after, i) => trader(i + 1, { firstSlot: BORN + after }));
    const report = asReport(see({ wallets, ...some }, [1, 2, 3, 4, 5].map((who) => has(who, 9_000 - who))));
    return report.nodes.flatMap(({ slotDelta }) => slotDelta ?? []);
  };
  assert.deepEqual(early({ known: LAUNCH + 4_000, knownSlot: BORN + 10_000 }), [100, 150]);
  assert.deepEqual(early({ known: LAUNCH + 2_163, knownSlot: BORN + 10_000 }), [100, 150, 151, 277]);
  // Of a coin that is a few seconds old nobody can measure it, so it is what it was over two days.
  assert.deepEqual(early({ known: LAUNCH + 9, knownSlot: BORN + 20 }), [100, 150, 151, 277]);
  assert.deepEqual(early({}), [100, 150, 151, 277]);
});

test("the rest of the page gets the same groups, numbers and shares as the map", () => {
  const picture = see({
    groups: [together("tx", 1, [1], [[1, 80_000, 3, 0], [2, 40_000, 1, 0]]), together("tx", 2, [2], [[4, 30_000, 1, 0], [5, 30_000, 1, 0]], { slot: BORN + 900, at: LAUNCH + 360 })],
    transfers: [{ from: W(1), to: W(3), coins: 20_000, times: 1, at: LAUNCH + 60, signature: TX(8) }],
    funders: [funded(6, W(80), { at: LAUNCH - 3_600 }), funded(7, W(81), { at: LAUNCH - 200_000 }), { ...funded(0, W(82)), wallet: MAKER }, { ...funded(0, EXCHANGE), wallet: W(82) }],
    wallets: [trader(1, {}), trader(6, { firstSlot: BORN + 30 }), trader(7, {})],
  }, [has(1, 31_000), has(3, 20_000), has(4, 30_000), has(6, 9_000), has(7, 8_000)]);
  const report = asReport(picture);
  assert.deepEqual(report.clusters.map(({ id, label, totalPct, count }) => [id, label, totalPct, count]), [[1, "Group 1", 5.1, 3], [2, "Group 2", 3, 2]]);
  assert.deepEqual([report.clusteredPct, report.launch], [8.1, { groups: 2, wallets: 4, took: 18, held: 6.1, passed: 2, later: true }]);
  const roles = new Map(report.nodes.map(({ address, roles, clusterId }) => [address, [clusterId, ...roles]]));
  assert.deepEqual([1, 3, 4, 6, 7].map((who) => roles.get(W(who))), [[1, "bundler"], [1, "hidden"], [2, "delayed"], [null, "fresh"], [null]]);
  const fresh = newOnes(picture);
  assert.deepEqual([fresh?.wallets, fresh?.held.toFixed(6)], [[W(6)], "0.900000"]);
  assert.equal(isNew(picture.bubbles.find(({ address }) => address === W(1))!, picture.launch), null);
  assert.deepEqual([report.creatorFunder?.address, report.creatorFunder?.grandparent, report.creatorFunder?.grandparentKind], [W(82), EXCHANGE, "cex"]);
});
