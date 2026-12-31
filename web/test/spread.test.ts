import assert from "node:assert/strict";
import test from "node:test";
import { readBooks } from "../src/lib/forensics/books.ts";
import { type Holding, judge, type Picture } from "../src/lib/forensics/judge.ts";
import { asReport } from "../src/lib/forensics/report.ts";
import { how, line, tell, tells, verdict } from "../src/lib/forensics/words.ts";
import type { ForensicsReport } from "../src/lib/forensics-read.ts";
import { fromMap } from "../src/lib/holders-read.ts";
import { marketOf, scoreSafety, type Standing } from "../src/lib/risk.ts";

const DIGITS = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const digits = (n: number) => [Math.floor(n / 58) % 58, n % 58].map((i) => DIGITS[i]).join("");
const W = (n: number) => `W${digits(n)}`.padEnd(44, "x");
const TX = (n: number) => `5${digits(n)}`.padEnd(88, "z");
const [MAKER, SUPPLY, BORN, LAUNCH] = [0, 1_000_000, 487_000_000, 1_798_600_000];

/** What somebody bought, or sold if it is below zero, so many seconds after the launch. */
type Trade = [who: number, after: number, coins: number];
/** The engine's page about a coin of a million pieces with these trades. */
function see(trades: readonly Trade[], holdings: Holding[], some: Record<string, unknown> = {}): Picture {
  const names = [...new Set(trades.map(([who]) => who))];
  const books = readBooks({
    at: LAUNCH + 3_600, sol: 60, mint: W(900), pair: null, maker: W(MAKER), supply: SUPPLY, price: 0.0001,
    launch: { slot: BORN, at: LAUNCH, signature: TX(999) }, seen: { tx: 1, bundle: 1, slot: 1 }, groups: [], funders: [], transfers: [], collectors: [], movesSince: LAUNCH,
    wallets: names.map((who) => {
      const first = LAUNCH + trades.find((one) => one[0] === who)![1];
      return { wallet: W(who), held: null, buys: 1, sells: 0, bought: 0, sold: 0, paid: 0, got: 0, part: 0, first, firstSlot: BORN + 5 * (first - LAUNCH), firstSignature: TX(who), received: 0, gave: 0, maker: who === MAKER ? 1 : 0 };
    }),
    moves: trades.map(([who, after, coins]) => [names.indexOf(who), LAUNCH + after, coins, Math.abs(coins) / 10_000]), ...some,
  });
  assert.ok(books);
  return judge(books, holdings, true);
}
const has = (who: number, coins: number): Holding => ({ address: W(who), coins, place: null });
const plain = (says: string) => says.replace(/\s/g, " ");

test("whoever sells, and every time somebody new buys as much in the same second, has spread it, and that is said", () => {
  // As the creator of a real coin did it: all of the curve at once, and then in parts to one new wallet after the other.
  const parts = [1, 2, 3, 4, 5].flatMap((who): Trade[] => [[MAKER, who, -100_000], [who, who, 98_000]]);
  const picture = see([[MAKER, 0, 800_000], ...parts, [9, 9, 5_000]], [...[1, 2, 3, 4].map((who) => has(who, 98_000)), has(MAKER, 300_000), has(9, 5_000)]);
  assert.equal(picture.groups.length, 1);
  const [group] = picture.groups;
  assert.deepEqual([...group.wallets].sort(), [0, 1, 2, 3, 4, 5].map(W).sort());
  assert.deepEqual([group.proven, group.launch, group.ties, group.spread], [false, false, ["spread"], { share: 49, by: 1, others: 5, maker: true }]);
  // The proof is the transaction in which each of them bought.
  assert.deepEqual(picture.links.map(({ from, to, tie, coins, signature }) => [from, to, tie, coins, signature]), [1, 2, 3, 4, 5].map((who) => [W(MAKER), W(who), "spread", 9.8, TX(who)]));
  assert.equal(line(group), "Dev spread 49% over 5 wallets");
  assert.equal(how(group), "dev spread 49% over 5 wallets");
  // It is a sign and no proof, so whoever points at it reads what it goes by.
  assert.equal(tells(group), "Dev spread 49% over 5 wallets. It was sold in parts, and each time a wallet that never had the coin bought as much in the same second.");
  assert.deepEqual(verdict(picture, "SOL"), { bold: "Dev spread 49% over 5 wallets.", rest: "Each of them bought in the same second in which as much was sold. Together they hold 69.2%." });
  assert.deepEqual(tell({ id: W(MAKER) }, picture, "SOL")!.reasons.map(({ says }) => plain(says)), ["Sold 49% in 5 parts, and each time a wallet that never had the coin bought as much in the same second."]);
  assert.deepEqual(tell({ id: W(2) }, picture, "SOL")!.reasons.map(({ says, signature }) => [plain(says), signature]), [["Bought 9.80% in the same second in which W11x…xxxx sold as much, 2 s after the launch.".replace("W11x…xxxx", tell({ id: W(MAKER) }, picture, "SOL")!.title), TX(2)]]);
  assert.deepEqual(asReport(picture).spread, { groups: 1, by: 1, wallets: 5, took: 49, held: 69.2, maker: true });
  // They count as linked, with the most that they had together at once.
  assert.deepEqual([picture.linked!.wallets, picture.linked!.took, picture.linked!.held.toFixed(1)], [6, 80, "69.2"]);
  assert.equal(asReport(picture).launch, null);
});

test("what only looks like it ties nobody", () => {
  const all = Array.from({ length: 12 }, (_, i) => has(i, 20_000 - i));
  const none = (trades: Trade[], some?: Record<string, unknown>) => assert.deepEqual(see([[MAKER, 0, 500_000], ...trades], all, some).links, []);
  const pair = (from: number, to: number, after: number, sold = 50_000, bought = 50_000, later = 0): Trade[] => [[from, after, -sold], [to, after + later, bought]];
  // Three times is chance.
  none([1, 2, 3].flatMap((who) => pair(MAKER, who, who)));
  // Another size, another second, or next to nothing.
  none([1, 2, 3, 4, 5].flatMap((who) => pair(MAKER, who, who * 2, 50_000, 45_000)));
  none([1, 2, 3, 4, 5].flatMap((who) => pair(MAKER, who, who * 2, 50_000, 50_000, 1)));
  none([1, 2, 3, 4, 5].flatMap((who) => pair(MAKER, who, who, 900, 900)));
  // Those who trade it all day, or one wallet again and again: that is a market.
  none([...[1, 2, 3, 4, 5].map((who): Trade => [who, 1, 10_000]), ...[1, 2, 3, 4, 5].flatMap((who) => pair(MAKER, who, who + 1))]);
  none([1, 2, 3, 4, 5].flatMap((after) => pair(MAKER, 1, after)));
  // Everybody sells to somebody else.
  none([1, 2, 3, 4, 5].flatMap((who): Trade[] => [[who, who, 50_000], ...pair(who, who + 5, who + 10)]));
});

test("those who bundled a launch are one hand, however many of them give it away", () => {
  const together = { id: "g1", kind: "bundle", slot: BORN, at: LAUNCH, txs: 1, signatures: [TX(500)], payers: [], tip: null, tips: 0, maker: 0, coins: 200_000, paid: 20, why: null, of: 4, wallets: [1, 2, 3, 4].map((who) => [W(who), 50_000, 5, 0]) };
  const trades = [...[1, 2, 3, 4].map((who): Trade => [who, 0, 50_000]), ...[1, 2, 3, 4].flatMap((who): Trade[] => [[who, who * 9, -50_000], [who + 10, who * 9, 49_500]])];
  const picture = see(trades, [11, 12, 13].map((who) => has(who, 49_500)), { groups: [together] });
  const [group, ...others] = picture.groups;
  assert.deepEqual([others.length, group.proven, group.wallets.length, group.buyers, group.spread], [0, true, 8, 4, { share: 19.8, by: 4, others: 4, maker: false }]);
  assert.equal(line(group), "4 wallets bundled 20%");
  assert.equal(how(group), "bought 20% together in one bundle, 4 wallets spread 19.8% over 4 wallets");
  assert.match(plain(verdict(picture, "SOL").bold), /^4 wallets bundled 20% at launch for 20 SOL\.$/);
  assert.equal(plain(verdict(picture, "SOL").rest), "They hold none of it now. 14.9% lies with 3 wallets they handed coins to.");
  // It counts as what is left of the bundle, and not once more.
  assert.equal(asReport(picture).spread, null);
});

test("many stakes of one size are a sign of their own, and only of a coin whose first trade is known", () => {
  const like = Array.from({ length: 16 }, (_, i) => has(100 + i, 15_000 - i * 60));
  const others = [has(1, 60_000), has(2, 41_000), has(3, 9_000), has(4, 6_000)];
  const picture = see([[1, 0, 60_000]], [...others, ...like]);
  assert.equal(picture.groups.length, 1);
  const [group] = picture.groups;
  assert.deepEqual([group.ties, group.proven, group.wallets.length, line(group)], [["size"], false, 16, "16 wallets hold 1.46% each"]);
  assert.deepEqual(picture.knots.map(({ tie, address }) => [tie, address]), [["size", null]]);
  assert.equal(tell({ id: picture.knots[0].id }, picture, "SOL")!.reasons[0].says, "16 wallets hold about 1.46% each. So many stakes of one size are rarely chance.");
  assert.deepEqual(verdict(picture, "SOL"), { bold: "16 wallets hold 1.46% each.", rest: "Together that is 23.3%. So many stakes of one size are rarely chance." });
  assert.equal(tells(group), "16 wallets hold 1.46% each. So many stakes of one size are rarely chance.");
  // They are no linked wallets, or the weakest sign would weigh as much as the others, and no list marks them as such.
  assert.equal(picture.linked?.wallets, 0);
  assert.deepEqual(asReport(picture).alike, { groups: 1, wallets: 16, held: 23.28 });
  assert.deepEqual(fromMap(picture).flatMap(({ marks, tied }) => [...marks.filter((mark) => mark === "linked"), ...(tied ? [tied] : [])]), []);

  const groups = (holdings: Holding[], some?: Record<string, unknown>) => see([[1, 0, 60_000]], holdings, some).groups.length;
  // Too few, too little together, or older than our books: then its team may hold it like that.
  assert.equal(groups([...others, ...like.slice(0, 14)]), 0);
  assert.equal(groups([...others, ...like.map(({ address, coins }) => ({ address, coins: coins * 0.6, place: null }))]), 0);
  assert.equal(groups([...others, ...like], { launch: null }), 0);
  // Pools and locks are no wallets.
  assert.equal(groups([...others, ...like.map((one, i): Holding => (i < 3 ? { ...one, place: { kind: "lock", name: "Lock" } } : one))]), 0);
});

test("the risk names it once: who spread it, stakes of one size, and a curve that was bought out at once", () => {
  const NOBODY = { count: 0, pct: 0, wallets: [] };
  const report = (some: Partial<ForensicsReport>): ForensicsReport => ({
    birthSlot: BORN, analyzedHolders: 50, nodes: [], edges: [], clusteredPct: 0, clusters: [], block0Bundlers: NOBODY, delayedBundlers: NOBODY, hiddenSplits: NOBODY, freshWallets: NOBODY, bridgeFunded: NOBODY, ...some,
  });
  const market: Standing = { money: 40_000, only: true, seen: true, cap: 500_000, top: 600_000, back: null, hour: 25_000, quiet: 3, bonded: true, failed: 0 };
  const of = (forensics: ForensicsReport | null, some: Partial<Standing> = {}) => scoreSafety({
    mintable: false, freezable: false, mutable: false, transferFeePct: null, permanentDelegate: false, transferHook: false, locked: 100, lockKind: "burned", top10Pct: 18, top1Pct: 4, devPct: 0, snipersPct: 2, lpMint: null, market: { ...market, ...some }, forensics,
  });
  const cluster = (totalPct: number) => ({ id: 1, kind: "transfer" as const, label: "Group 1", root: null, wallets: [], totalPct, count: 51 });
  const [one, several] = [{ groups: 1, by: 1 }, { groups: 2, by: 2 }];
  const spread = of(report({ clusters: [cluster(75.6)], clusteredPct: 75.6, spread: { ...one, wallets: 50, took: 77.4, held: 75.6, maker: true } }));
  assert.deepEqual(spread.risks, [{ name: "Dev spread it over 50 wallets", says: "77.4% of it was sold in parts, and each time a wallet that never had it bought as much in the same second. Together they hold 75.6% now.", bad: true }]);
  assert.equal(spread.score, 65);
  // All of it sold again hit everybody else, and next to nothing is not worth a word.
  assert.ok(of(report({ clusters: [cluster(0)], spread: { ...one, wallets: 27, took: 58, held: 0, maker: false } })).score! >= 45);
  assert.equal(of(report({ clusters: [cluster(0.5)], clusteredPct: 0.5, spread: { ...one, wallets: 4, took: 0.6, held: 0.5, maker: false } })).score, 0);
  // Who it was is never more than what is known.
  const who = (some: { groups: number; by: number }, maker: boolean) => of(report({ clusters: [cluster(80)], clusteredPct: 80, spread: { ...some, wallets: 55, took: 91, held: 80, maker } })).risks[0].name;
  assert.deepEqual([who(several, true), who(several, false), who(one, false)], ["Dev and others spread it over 55 wallets", "2 wallets spread it over 55 wallets", "One wallet spread it over 55 wallets"]);

  const alike = of(report({ clusters: [cluster(35.3)], clusteredPct: 35.3, alike: { groups: 1, wallets: 24, held: 35.3 } }));
  assert.deepEqual(alike.risks, [{ name: "24 wallets of one size hold 35%", says: "Each of them holds about 1.5% of it. So many stakes of one size are rarely chance.", bad: true }]);
  const sizes = of(report({ clusters: [cluster(29.6), cluster(19.8)], clusteredPct: 49.4, alike: { groups: 2, wallets: 40, held: 49.4 } }));
  assert.deepEqual(sizes.risks, [{ name: "40 wallets of 2 sizes hold 49%", says: "Those of one size hold almost the same. So many stakes of one size are rarely chance.", bad: true }]);

  const DAY = 86_400;
  const full = (after: number, ago: number) => of(null, { full: { after, ago } });
  assert.deepEqual(full(0, 600).risks, [{ name: "Bought out at launch", says: "Its curve was full in the same second as its first trade.", bad: true }]);
  assert.equal(full(1, 600).risks[0].says, "Its curve was full 1 second after its first trade.");
  // A coin that lives on for a week has shown more than its first second did.
  assert.deepEqual([full(2, 600), full(3, 600), full(0, 4 * DAY), full(0, 8 * DAY)].map(({ score }) => score), [25, 0, 13, 0]);
  // When it left its curve is in the engine's row.
  const row = [W(900), "Coin", "COIN", LAUNCH, 0.0005, null, 1_000_000_000, 40_000, 900, 18, 0, 2, null, LAUNCH + 1, W(901), null, W(0), 1, 1, 0, LAUNCH + 60];
  assert.deepEqual(marketOf({ at: LAUNCH + 61, since: LAUNCH - 9, sol: 60, rows: [row] }, null, null)?.full, { after: 1, ago: 60 });
});
