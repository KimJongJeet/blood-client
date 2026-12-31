import assert from "node:assert/strict";
import test from "node:test";
import { LIMITS } from "../src/lib/forensics/report.ts";
import type { ForensicsReport, FunderKind } from "../src/lib/forensics-read.ts";
import { highNow, nameOf } from "../src/lib/high.ts";
import { backerOf, type Facts, marketOf, type Standing, scoreSafety } from "../src/lib/risk.ts";
import type { UnreadPool } from "../src/lib/unread/merge.ts";

/** A coin with money in its pool that people trade. */
const HEALTHY: Standing = { money: 40_000, only: true, seen: true, cap: 500_000, top: 600_000, back: null, hour: 25_000, quiet: 3, bonded: true, failed: 0 };
const CLEAN: Facts = {
  mintable: false, freezable: false, mutable: false, transferFeePct: null, permanentDelegate: false, transferHook: false,
  locked: 100, lockKind: "burned", top10Pct: 18.5, top1Pct: 4.2, devPct: 0, snipersPct: 2.1,
  lpMint: "EmEqUDRz18KPJuAVUB4oAYocB3b71SYzPt7wNc6w5Mvw", market: HEALTHY,
};
const NOBODY = { count: 0, pct: 0, wallets: [] };
type Launch = NonNullable<ForensicsReport["launch"]>;
/** What each group holds, the launch bundle, who is new, and who paid the creator. */
const people = ({ groups = [], launch = null, fresh = [0, 0], payer }: { groups?: number[]; launch?: Launch | null; fresh?: [count: number, pct: number]; payer?: ForensicsReport["creatorFunder"] }): ForensicsReport => ({
  birthSlot: 310_000_000, analyzedHolders: 25, nodes: [], edges: [],
  clusters: groups.map((totalPct, i) => ({ id: i + 1, kind: "funder" as const, label: `Group ${i + 1}`, root: null, wallets: [], totalPct, count: 2 })),
  clusteredPct: groups.reduce((sum, held) => sum + held, 0),
  launch, block0Bundlers: NOBODY, delayedBundlers: NOBODY, hiddenSplits: NOBODY, bridgeFunded: NOBODY,
  freshWallets: { count: fresh[0], pct: fresh[1], wallets: [] },
  ...(payer ? { creatorFunder: payer } : {}),
});
const of = (facts: Partial<Facts> = {}) => scoreSafety({ ...CLEAN, ...facts });
const at = (market: Partial<Standing>) => of({ market: { ...HEALTHY, ...market } });
const names = ({ risks }: ReturnType<typeof of>) => risks.map(({ name }) => name);

test("nothing speaks against a healthy coin, and what is known of it is handed on", () => {
  const forensics = people({ groups: [1.5, 2], launch: { groups: 1, wallets: 2, took: 2.5, held: 0.9, passed: 0 }, fresh: [2, 6] });
  const clean = of({ forensics });
  assert.equal(clean.score, 0);
  assert.deepEqual(clean.risks, []);
  assert.equal(clean.forensics, forensics);
  assert.equal(clean.lockKind, "burned");
  assert.equal(of().forensics, null);
  assert.equal(of({ top10Pct: 18.123456 }).top10Pct, 18.12);
});

test("a pool with almost nothing in it is never green, and a full one is nothing to talk about", () => {
  const pool = (money: number) => at({ money, cap: money * 10, top: money * 10 });
  const empty = pool(22.93);
  assert.equal(empty.score, 65);
  assert.deepEqual(empty.risks, [{ name: "Pool almost empty", says: "All its holders together can get no more than $22.9 for it.", bad: true }]);
  assert.deepEqual([0, 1_000, 5_000, 10_000].map((money) => pool(money).score), [65, 33, 10, 0]);
  assert.deepEqual([names(pool(1_000)), names(pool(5_000))], [["Little in the pool"], ["Small pool"]]);
});

test("a coin that has crashed, that nobody trades, or whose cap hangs on next to no money says so", () => {
  const crashed = at({ cap: 100_000, top: 600_000 });
  assert.equal(crashed.score, 33);
  assert.deepEqual(crashed.risks, [{ name: "Crashed", says: "It has been worth $600K and is worth $100K now.", bad: true }]);
  assert.deepEqual(names(at({ cap: 200_000, top: 600_000 })), ["Well under its top"]);
  // Half of it is what every coin loses now and then.
  assert.equal(at({ cap: 310_000, top: 600_000 }).score, 0);
  assert.equal(at({ top: null }).score, 0);

  assert.deepEqual(at({ hour: 0 }).risks, [{ name: "Dead market", says: "Only $0 was traded in the last hour.", bad: true }]);
  assert.deepEqual(at({ quiet: 7_200 }).risks, [{ name: "Dead market", says: "The last trade was 2h ago.", bad: true }]);
  assert.deepEqual([at({ hour: 0 }).score, at({ quiet: 7_200 }).score, at({ hour: 400 }).score, at({ hour: null, quiet: 500 }).score], [35, 35, 7, 0]);
  assert.deepEqual(names(at({ hour: 400 })), ["Hardly traded"]);

  // $638K behind $393M. On a curve the same figures mean nothing, for it always pays.
  const hollow = at({ money: 638_266, cap: 393_500_000, top: 393_600_000 });
  assert.equal(hollow.score, 45);
  assert.deepEqual(hollow.risks, [{ name: "Low liquidity for its cap", says: "1% of all coins is worth $3.94M, and there is $638K in its pools.", bad: true }]);
  assert.equal(at({ money: 638_266, cap: 393_500_000, top: 393_600_000, bonded: false }).score, 0);

  assert.deepEqual(at({ failed: 187 }).risks, [{ name: "Serial launcher", says: "Its creator has launched 187 other coins that never left the curve.", bad: true }]);
  assert.equal(at({ failed: 2 }).score, 0);
});

test("a coin that is traded on exchanges, or in pools that nobody here reads, is not judged by what is seen of it", () => {
  // TRUMP on December 30, 2026: $2.3K in the pools that our engine reads, and most of what is traded lies on exchanges.
  const facts: Partial<Facts> = { top10Pct: 81.31, top1Pct: 63.14, devPct: null, snipersPct: null, locked: 1.5, lockKind: "unlocked" };
  const trump = of({ ...facts, market: { ...HEALTHY, money: 2_462_000, only: false, seen: false, cap: 750_640_000, top: 775_000_000, hour: null, quiet: null } });
  assert.equal(trump.score, 70);
  assert.deepEqual(names(trump), ["Top 10 hold 81%", "One wallet holds 63%"]);
  // The same coin if its pools were all there is.
  assert.deepEqual(names(of({ ...facts, market: { ...HEALTHY, money: 2_462_000, cap: 750_640_000 } })), ["Liquidity can be pulled", "Top 10 hold 81%", "One wallet holds 63%", "Low liquidity for its cap"]);
  assert.equal(at({ money: 20, only: false }).score, 0);
});

test("a coin that stands for something else is worth what its keeper has", () => {
  const usdc = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
  const dollar = of({ backer: backerOf(usdc), mintable: true, freezable: true, mutable: true, top10Pct: 41.6, top1Pct: 23.52, market: null });
  assert.equal(dollar.score, 5);
  assert.deepEqual(dollar.risks, [{ name: "Backed by Circle", says: "It is worth what Circle keeps for it, and Circle can freeze any wallet.", bad: false }]);
  assert.equal(of({ backer: "Jito", mintable: true }).risks[0].says, "It is worth what Jito keeps for it.");
  assert.equal(backerOf("SNKYX2Lf3g146FMDXri48Cqi9cWi3SStbno74Ndpump"), null);
});

test("what nobody knows does not look safe, and what is bad stays bad", () => {
  assert.equal(of({ market: null }).score, null);
  assert.equal(at({ money: null }).score, null);
  assert.equal(of({ market: null, top10Pct: null, top1Pct: null, devPct: null, snipersPct: null, locked: null, lockKind: null, mintable: null, freezable: null, mutable: null }).score, null);
  assert.equal(of({ market: null, mintable: true }).score, 60);
  assert.deepEqual(names(of({ market: null, mintable: true })), ["More can be minted"]);
});

test("a dead coin whose launch was bundled and dumped is as bad as it gets", () => {
  // INUYEAR on December 30, 2026: today's number was 5.
  const dead = scoreSafety({
    ...CLEAN, locked: 100, lockKind: "curve", lpMint: null, top10Pct: 1.37, top1Pct: 0.51, snipersPct: 0,
    market: { ...HEALTHY, money: 22.9, cap: 1_690, top: 9_640, hour: 0, quiet: 2_401, bonded: false, failed: 0 },
    forensics: people({ groups: [0, 0, 0], launch: { groups: 3, wallets: 6, took: 22.021, held: 0, passed: 0 } }),
  });
  assert.equal(dead.score, 90);
  assert.deepEqual(names(dead), ["Pool almost empty", "Dead market", "Crashed", "Bundled and dumped"]);
});

test("what somebody is still allowed to do with a coin counts by itself", () => {
  const alone: [Partial<Facts>, number, string, boolean][] = [
    [{ mintable: true }, 60, "More can be minted", true],
    [{ freezable: true }, 60, "Can be frozen", true],
    [{ permanentDelegate: true }, 70, "Coins can be taken back", true],
    [{ defaultFrozen: true }, 60, "Starts frozen", true],
    [{ transferHook: true }, 25, "Runs a program", true],
    [{ transferFeePct: 12 }, 45, "12% tax", true],
    [{ transferFeePct: 2.5 }, 11, "2.5% tax", false],
    [{ transferFeePct: 0.1 }, 5, "0.1% tax", false],
    [{ locked: 0, lockKind: "unlocked" }, 50, "Liquidity can be pulled", true],
    [{ locked: 50, lockKind: "unlocked" }, 21, "Liquidity is partly unlocked", false],
    [{ mutable: true }, 5, "Name can change", false],
    [{ closeAuthority: true }, 5, "Mint can be closed", false],
    [{ top10Pct: 75 }, 45, "Top 10 hold 75%", true],
    [{ top10Pct: 65 }, 35, "Top 10 hold 65%", true],
    [{ top10Pct: 38.4 }, 8, "Top 10 hold 38%", false],
    [{ top1Pct: 30 }, 36, "One wallet holds 30%", true],
    [{ devPct: 15 }, 25, "Creator holds 15%", true],
    [{ snipersPct: 20 }, 18, "Snipers hold 20%", false],
  ];
  for (const [facts, score, name, bad] of alone) {
    const one = of(facts);
    assert.equal(one.score, score, name);
    assert.deepEqual(one.risks.map((risk) => [risk.name, risk.bad]), [[name, bad]]);
    assert.ok(one.risks[0].says.length > 20, name);
  }
  for (const none of [{ transferFeePct: 0 }, { locked: 80, lockKind: "unlocked" as const }, { locked: 0, lockKind: null }, { top10Pct: 34 }, { top1Pct: 10 }, { devPct: 4 }, { snipersPct: 9 }]) assert.equal(of(none).score, 0);
});

test("a second thing takes its part of what the first has left, the heaviest is said first, and eight are enough", () => {
  assert.equal(of({ mintable: true, freezable: true }).score, 84);
  const two = of({ mutable: true, mintable: true });
  assert.equal(two.score, 62);
  assert.deepEqual(names(two), ["More can be minted", "Name can change"]);

  const all = of({
    mintable: true, freezable: true, mutable: true, transferFeePct: 12, permanentDelegate: true, transferHook: true, defaultFrozen: true, closeAuthority: true,
    locked: 0, lockKind: "unlocked", top10Pct: 65, top1Pct: 30, devPct: 15, snipersPct: 25, market: { ...HEALTHY, money: 0, hour: 0 },
    forensics: people({ groups: [24.5, 33.2], launch: { groups: 1, wallets: 6, took: 31, held: 24.5, passed: 0 }, fresh: [8, 40] }),
  });
  assert.equal(all.score, 100);
  assert.equal(all.risks.length, 8);
  assert.ok(all.risks.every(({ bad }) => bad));
  assert.deepEqual(names(all).slice(0, 2), ["Coins can be taken back", "Bundle still holds 25%"]);
});

test("a launch bundle weighs by what it dumped and by what it still has", () => {
  const scored = (launch: Launch) => of({ forensics: people({ launch, groups: [launch.held + launch.passed] }) });
  // Next to nothing was bought together, and it is sold.
  assert.deepEqual([scored({ groups: 1, wallets: 2, took: 1.4, held: 0, passed: 0 }).score, scored({ groups: 1, wallets: 2, took: 1.4, held: 0, passed: 0 }).risks], [0, []]);

  const sold = scored({ groups: 3, wallets: 9, took: 30, held: 0, passed: 0 });
  assert.equal(sold.score, 45);
  assert.deepEqual(sold.risks, [{ name: "Bundled and dumped", bad: true, says: "9 wallets bundled 30% of it at the launch. They have sold all of it." }]);

  const some = scored({ groups: 1, wallets: 4, took: 12, held: 3.1, passed: 0 });
  assert.equal(some.score, 18);
  assert.deepEqual(some.risks, [{ name: "Bundle still holds 3%", bad: false, says: "4 wallets bundled 12% of it at the launch. They hold 3.1% now." }]);

  // Whoever got the coins from those who bundled holds them for them.
  const passed = scored({ groups: 1, wallets: 4, took: 12, held: 3, passed: 6.5 });
  assert.equal(passed.score, 30);
  assert.equal(passed.risks[0].bad, true);
  assert.match(passed.risks[0].says, /They hold 3% now, and 6\.5% lies with wallets they sent coins to\./);

  const all = scored({ groups: 2, wallets: 12, took: 27, held: 24, passed: 0 });
  assert.equal(all.score, 65);
  assert.equal(all.risks[0].bad, true);
  // What was bundled later weighs the same, but nobody says that it was the launch.
  assert.equal(scored({ groups: 1, wallets: 4, took: 12, held: 3.1, passed: 0, later: true }).risks[0].says, "4 wallets bundled 12% of it. They hold 3.1% now.");
});

test("a figure that is orange above has its word below, and one that is red is bad", () => {
  const facts: Record<keyof typeof LIMITS, (share: number) => Partial<Facts>> = {
    top10: (top10Pct) => ({ top10Pct }),
    top1: (top1Pct) => ({ top1Pct }),
    maker: (devPct) => ({ devPct }),
    snipers: (snipersPct) => ({ snipersPct }),
    left: (held) => ({ forensics: people({ groups: [held], launch: { groups: 1, wallets: 3, took: held, held, passed: 0 } }) }),
    linked: (held) => ({ forensics: people({ groups: [held] }) }),
    fresh: (held) => ({ forensics: people({ fresh: [3, held] }) }),
  };
  for (const name of Object.keys(facts) as (keyof typeof LIMITS)[]) {
    const [orange, red] = LIMITS[name];
    const said = (share: number) => of(facts[name](share)).risks.map(({ bad }) => bad);
    assert.deepEqual([said(orange - 0.1), said(orange), said(red - 0.1), said(red)], [[], [false], [false], [true]], name);
  }
  // SOCK on December 31, 2026: it said 0, and that nothing was found against it, below 7.32% in orange.
  const sock = of({ top10Pct: 17.2, forensics: people({ groups: [7.09, 0.23] }), market: { ...HEALTHY, money: 41_600, cap: 310_000, top: 525_000 } });
  assert.deepEqual([sock.score, sock.risks], [8, [{ name: "Linked wallets hold 7%", bad: false, says: "2 groups of linked wallets hold 7.3% of it." }]]);
});

test("linked and new wallets count beside the launch bundle, and nobody twice", () => {
  const scored = (groups: number[], launch?: Launch) => of({ forensics: people({ groups, launch }) });
  assert.deepEqual(scored([2, 1.9]).risks, []);
  const many = scored([14.5]);
  assert.equal(many.score, 24);
  assert.deepEqual(many.risks, [{ name: "Linked wallets hold 15%", bad: false, says: "1 group of linked wallets holds 14.5% of it." }]);
  const most = scored([20, 13.2]);
  assert.equal(most.score, 45);
  assert.deepEqual(most.risks, [{ name: "Linked wallets hold 33%", bad: true, says: "2 groups of linked wallets hold 33.2% of it." }]);

  // The first group is the launch bundle: what it holds is said once.
  const both = scored([24, 10], { groups: 1, wallets: 6, took: 26, held: 24, passed: 0 });
  assert.equal(both.score, 70);
  assert.deepEqual(names(both), ["Bundle still holds 24%", "Linked wallets hold 10%"]);
  assert.match(both.risks[1].says, /^1 group .* holds 10% of it\.$/);

  const fresh = of({ forensics: people({ fresh: [8, 22] }) });
  assert.equal(fresh.score, 29);
  assert.deepEqual(fresh.risks, [{ name: "Fresh wallets hold 22%", bad: true, says: "8 wallets that got their first SOL less than a day before buying hold 22% of it." }]);
  assert.deepEqual(of({ forensics: people({ fresh: [1, 40] }) }).risks, [{ name: "Fresh wallets hold 40%", bad: true, says: "1 wallet that got its first SOL less than a day before buying holds 40% of it." }]);
});

test("a creator whose first SOL came out of a mixer or over a bridge, itself or one wallet before", () => {
  const paid = (kind: FunderKind | null, label: string | null, grandparentKind: FunderKind | null = null, grandparentLabel: string | null = null) =>
    of({ forensics: people({ payer: { address: "4AV2Qzp3N4c9RfzyEbNZs2wqWfW4EwKnnxFAZCndvfGh", label, kind, fundedSol: 3.5, fundedAt: 1_760_000_000, grandparent: grandparentKind && "4CgyHKuP6yi1vbmcdsArngEKcETR4nZupqYEMk2hEoQd", grandparentLabel, grandparentKind } }) });
  assert.deepEqual([paid("mixer", "Privacy Cash").score, paid("mixer", "Privacy Cash").risks], [40, [{ name: "Creator paid by a mixer", bad: true, says: "The creator's first SOL came from Privacy Cash." }]]);
  assert.deepEqual([paid("wallet", null, "mixer", "Elusiv").score, paid("wallet", null, "mixer", "Elusiv").risks], [40, [{ name: "Creator paid by a mixer", bad: true, says: "The creator's first SOL came from a wallet that Elusiv paid." }]]);
  assert.deepEqual([paid("bridge", "FixedFloat").score, paid("bridge", "FixedFloat").risks], [15, [{ name: "Creator paid by a bridge", bad: false, says: "The creator's first SOL came from FixedFloat." }]]);
  assert.deepEqual([paid("wallet", null, "bridge", "ChangeNOW").score, paid("wallet", null, "bridge", "ChangeNOW").risks[0].says], [15, "The creator's first SOL came from a wallet that ChangeNOW paid."]);
  assert.match(paid("mixer", null).risks[0].says, /came from a mixer\.$/);
  // The mixer is the worse one of the two, whoever of them comes first.
  assert.equal(paid("bridge", "FixedFloat", "mixer", "Elusiv").score, 40);
  assert.deepEqual([paid("cex", "Binance").score, paid("wallet", null).score], [0, 0]);
});

/** The engine's row for INUYEAR, as it came on December 30, 2026, and its hourly candles. */
const NOW = 1_798_662_008;
const ROW = ["588pvFZCjehjp1L8cySQepwx25NfkvVwrLMr2GfKpump", "Happ-Inu Year", "INUYEAR", 1_798_653_633, 0.0000016900543, 2.868928e-8, 1_000_000_000, 22.931707, 11, 1.3744665, 0, 0, 1.7330306, 0, null, null, "2KpyuVTa66n26Z2uyDCbdmtbQn3iwPnpFaRSvBcBLgXZ", 1, 0, 0, 1_798_660_766,
  [0, 0, 0, 0, 0, 0, 0, 0], [0, 0, 0, 0, 0, 0, 0, 0], [-2.4041104, 0, 3, 0, 21.755882, 4, -21.428572, -48.86663], [2.6119957, 710, 612, 17550.648, 17376.236, 375, 0, 0], [2.6119957, 710, 612, 17550.648, 17376.236, 375, 0, 0], NOW, 487_925_105, 1_798_658_441, 0, 0];
const page = (changes: Record<number, unknown> = {}) => ({ at: NOW, since: 1_798_453_281, sol: 58.908913, rows: [ROW.map((one, i) => (i in changes ? changes[i] : one))] });
const CANDLES = { at: NOW, sol: 58.9, supply: 1_000_000_000, candles: [[1_798_653_600, 2.7958993e-8, 1.6405119e-7, 2.7958993e-8, 3.154314e-8, 592.407, 58.731274], [1_798_657_200, 3.154314e-8, 3.154314e-8, 2.868928e-8, 2.868928e-8, 0.37, 58.8]] };

test("the most that a coin has been worth is its all-time high only if the engine has seen its first trade", () => {
  const most = (market: Standing | null) => of({ market }).high;
  const born = most(marketOf(page(), null, CANDLES));
  assert.deepEqual([Math.round(born?.cap ?? 0), born?.back, nameOf(born)], [9_635, null, "ATH"]);
  // The books begin in the middle of its life, and maybe in the middle of their first hour.
  const older = most(marketOf(page({ 3: 0 }), null, CANDLES));
  assert.deepEqual([Math.round(older?.cap ?? 0), older?.back, nameOf(older)], [9_635, NOW - 1_798_657_200, "1h high"]);
  assert.equal(nameOf(most(marketOf(page({ 3: 1_798_650_000 }), null, CANDLES))), "1h high");
  // Two days are no all-time high either, and less than an hour says nothing.
  assert.equal(nameOf({ cap: 124_000_000, back: 2.4 * 86_400 }), "2d high");
  assert.equal(most(marketOf(page({ 3: 0 }), null, { ...CANDLES, candles: CANDLES.candles.slice(1) })), null);
  assert.equal(most(marketOf(page(), null, null)), null);
  assert.equal(nameOf(null), "ATH");
  // It is worth more now than when somebody has looked last.
  assert.deepEqual([highNow(born, 12_000)?.cap, Math.round(highNow(born, 1_690)?.cap ?? 0), highNow(null, 12_000)], [12_000, 9_635, null]);
});

test("where the market of a coin stands comes out of the engine's own row and candles", () => {
  const market = marketOf(page({ 28: 0 }), null, CANDLES);
  assert.ok(market?.top && market.cap);
  assert.deepEqual([market.money, Math.round(market.cap), Math.round(market.top), market.quiet, market.bonded, market.failed], [22.931707, 1_690, 9_635, 1_242, false, 0]);
  assert.ok(Math.abs((market.hour ?? 0) - 21.755882) < 1e-9);

  // While the engine was away it saw no trade, and that is no silence.
  const away = marketOf(page({ 28: NOW - 60 }), null, CANDLES);
  assert.deepEqual([away?.hour, away?.quiet], [null, 60]);
  // Nobody has to have traded for an hour what is ten minutes old.
  assert.equal(marketOf(page({ 3: NOW - 600, 28: 0, 20: NOW - 5 }), null, CANDLES)?.hour, null);
  // One whose birth nobody saw is as old as the engine at least.
  assert.equal(marketOf(page({ 3: 0, 28: 0 }), null, CANDLES)?.hour !== null, true);

  // The pump.fun pool of a coin that left its curve, and a creator with 188 coins of which one more made it.
  const left = marketOf(page({ 12: 100, 13: NOW - 900, 14: "5oKPr4jaMPmbXpojYAi4BEuAd8D8joxV8FQkwxUKuLqJ", 17: 188, 18: 2 }), null, CANDLES);
  assert.deepEqual([left?.bonded, left?.failed], [true, 186]);
  assert.equal(marketOf(page({ 17: 188, 18: 0 }), null, CANDLES)?.failed, 187);
  assert.equal(marketOf(page({ 16: null }), null, CANDLES)?.failed, null);

  // A price of yesterday is none.
  const old = marketOf(page({ 4: null, 7: null }), null, null);
  assert.deepEqual([old?.money, old?.cap, old?.top, old?.hour, old?.quiet], [null, null, null, null, null]);
  for (const nothing of [null, {}, { at: NOW, since: 1, rows: [] }, "?"]) assert.equal(marketOf(nothing, null, CANDLES), null);
});

test("the money in all the pools of a coin counts, and who reads the smaller part of them says nothing about its trades", () => {
  const pools = { at: NOW, since: 1, sol: 58.9, pools: [["HKuJrP5tYQLbEUdjKwjgnHs2957QKjR2iWhJKTtMa1xs", "Raydium CPMM", "SOL", 1_937.4, 27.9, 59, 0.87, 0], ["uCk125EJf7iCjz43aSdzuyMAT5eii6c5zKVxEnGnosa", "Raydium", "SOL", 1_268, 17.8, 56, 0.94, 0]] };
  // Both sides stand in the page about the pools.
  assert.ok(Math.abs((marketOf(page(), pools, CANDLES)?.money ?? 0) - 1_602.7) < 1e-9);
  // Our engine says that next to nothing lies behind its price, and the other pools say what does. Nor are its highs any then.
  const unread = (price: number, ...money: number[]): UnreadPool[] => money.map((money, i) => ({ address: `${i}`, dex: "Orca", against: "SOL", price, money, coins: 1e9 }));
  const most = marketOf(page({ 4: 0.8, 28: 0, 29: 1 }), pools, CANDLES, unread(0.75, 2_000_000, 459_754));
  assert.deepEqual([Math.round(most?.money ?? 0), most?.only, most?.seen, most?.cap, most?.top, most?.hour, most?.quiet], [2_461_357, true, false, 750_000_000, null, null, null]);
  assert.equal(marketOf(page({ 29: 1 }), pools, CANDLES)?.cap, null);
  // A little more somewhere else changes nothing about that.
  const little = marketOf(page({ 28: 0 }), pools, CANDLES, unread(0.75, 900));
  assert.deepEqual([little?.seen, little?.quiet, Math.round(little?.cap ?? 0)], [true, 1_242, 1_690]);
  const untold = marketOf(page(), pools, CANDLES, null);
  assert.deepEqual([untold?.money, untold?.seen], [null, false]);
  const listed = marketOf(page({ 28: 0 }), pools, CANDLES, [], true);
  assert.deepEqual([listed?.only, listed?.seen, listed?.hour], [false, false, null]);
});

test("nobody else is named as the one who says it", () => {
  const all = of({ mintable: true, freezable: true, transferHook: true, transferFeePct: 7, locked: 10, lockKind: "unlocked", market: { ...HEALTHY, money: 50, hour: 0, failed: 30 }, forensics: people({ launch: { groups: 1, wallets: 3, took: 20, held: 5, passed: 0 }, groups: [5, 30] }) });
  for (const { name, says } of all.risks) assert.doesNotMatch(`${name} ${says}`, /rugcheck|jupiter|birdeye|dexscreener|helius/i);
});
