import type { ForensicsReport } from "./forensics-read.ts";
import { LIMITS } from "./forensics/report.ts";
import { list, number, record } from "./market-read.ts";
import { age, dollars } from "./money.ts";
import { readCoins, readOurCandles, readOurPools } from "./ours-read.ts";
import { roundPct, type SafetyReport, type SafetyRisk } from "./safety-read.ts";
import { type UnreadPool, worthOf } from "./unread/merge.ts";

// How much speaks against buying a coin now, from 0 to 100, and what that is. Every thing that is found takes its part of what the others have
// left: so one that is bad enough is enough, and a second one makes it worse without the sum running over.

/** Where the market of a coin stands. Null is not known. */
export type Standing = {
  /** The money in its pools or on its curve, in dollars. */
  money: number | null;
  /** Whether that is all that its holders can get for it. Of some coins more lies on exchanges than in pools. */
  only: boolean;
  /** Whether the engine reads along where most of it is traded. */
  seen: boolean;
  /** What all of it is worth now, and the most that it has been worth. */
  cap: number | null;
  top: number | null;
  /** For how many seconds back the top is known, null if from its first trade on. */
  back: number | null;
  /** What was traded in the last hour, in dollars, and how many seconds ago the last trade was. */
  hour: number | null;
  quiet: number | null;
  /** It left its curve, so its pools alone pay for it. */
  bonded: boolean;
  /** How many seconds after its first trade the curve was full, and how many seconds ago that was. */
  full?: { after: number; ago: number } | null;
  /** How many other coins its creator has launched that never got that far. */
  failed: number | null;
};

export type Facts = Omit<SafetyReport, "score" | "high" | "risks" | "forensics"> & {
  defaultFrozen?: boolean;
  closeAuthority?: boolean;
  forensics?: ForensicsReport | null;
  market?: Standing | null;
  /** Who keeps what the coin stands for. */
  backer?: string | null;
};

/** Coins that stand for something else, and who keeps that for them. New ones are made and old ones taken back as it comes and goes. */
const BACKED: Readonly<Record<string, string>> = {
  EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v: "Circle", // USDC
  HzwqbKZw8HxMN6bF2yFZNrht3c2iXXzpKcFu7uBEDKtr: "Circle", // EURC
  Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB: "Tether", // USDT
  "2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo": "PayPal", // PYUSD
  "2u1tszSeqZ3qBWF3uNGPFc8TzMk2tdiwknnRMWGWjGWH": "Paxos", // USDG
  USDSwr9ApdHk5bvJKMjzff41FfuX8bSxdKcR81vTwcA: "Sky", // USDS
  "9zNQRsGLjNKwCUU5Gq5LR8beUCPzQMVMqKAi3SSZh54u": "First Digital", // FDUSD
  USD1ttGY1N17NEEHLmELoaybftRBUSErhqYiQzvEmuB: "World Liberty Financial", // USD1
  cbbtcf3aa214zXHbiAZQwf4122FBYbraNdFqgw4iMij: "Coinbase", // cbBTC
  "3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh": "Wormhole", // WBTC
  "7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs": "Wormhole", // WETH
  J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn: "Jito", // JitoSOL
  mSoLzYCxHdYgdzU16g5QSh3i5K3z3KZK7ytfqcJm7So: "Marinade", // mSOL
  bSo13r4TkiE4KumL71LsHTPpL2euBYLFx6h9HP3piy1: "BlazeStake", // bSOL
  jupSoLaHXQiZZTSfEWMTRRgpnyFm8f6sZdosWBjx93v: "Jupiter", // JupSOL
};
export const backerOf = (mint: string): string | null => BACKED[mint] ?? null;

const [HOUR, DAY] = [3_600, 86_400];

/** The market out of the engine's row for the coin, its pools and its hourly candles. `unread` are the pools that the engine does not read,
 *  null if nobody can tell, and `listed` says that more of the coin lies on exchanges than in pools. */
export function marketOf(page: unknown, pools: unknown, candles: unknown, unread: readonly UnreadPool[] | null = [], listed = false): Standing | null {
  const read = readCoins(page);
  const market = read?.coins[0]?.market;
  if (!read || !market) return null;
  const row = list(list(record(page).rows)[0]);
  const [made, left, last, hole] = [3, 13, 20, 28].map((at) => number(row[at], 0) ?? 0);
  const [now, since] = [read.at / 1000, read.since / 1000];
  // Nobody can say that a coin was not traded while the engine was away.
  const from = Math.max(hole, made || since);
  const { bought, sold } = market.stats["1h"];
  const its = readOurPools(pools);
  const inPools = (its?.liquidity ?? 0) / 2;
  const here = market.liquidity === null && !inPools ? null : Math.max((market.liquidity ?? 0) / 2, inPools);
  const others = unread?.filter(({ address }) => !its?.pools.some((one) => one.address === address)) ?? [];
  const elsewhere = unread && others.reduce((sum, { money }) => sum + money, 0);
  const seen = market.price !== null && !listed && elsewhere !== null && elsewhere <= (here ?? 0);
  const hours = readOurCandles(candles, { what: "cap", unit: "usd" })?.candles ?? [];
  const back = hours.length && !(made && hours[0].time <= made) ? now - hours[0].time - HOUR : null;
  return {
    money: elsewhere === null || (here === null && !elsewhere) ? null : (here ?? 0) + elsewhere,
    only: !listed,
    seen,
    // The engine does not say what all of it is worth if next to nothing lies in its own pools, and then its highs say nothing either.
    cap: market.cap ?? worthOf(others, market.supply),
    // The top of less than an hour says nothing about a coin that is older.
    top: market.cap !== null && hours.length && (back === null || back >= HOUR) ? Math.max(...hours.map(({ high }) => high)) : null,
    back,
    hour: seen && now - from >= HOUR ? bought + sold : null,
    quiet: seen ? Math.max(now - Math.max(last, from), 0) : null,
    bonded: market.curve === null || market.pool !== null,
    full: made && left ? { after: Math.max(left - made, 0), ago: Math.max(now - left, 0) } : null,
    failed: market.makerCoins === null ? null : Math.max(market.makerCoins - (market.makerBonded ?? 0) - (market.pool ? 0 : 1), 0),
  };
}

/** How far `value` has come from `none` to `all`, between 0 and 1. */
const slope = (value: number, none: number, all: number) => Math.min(Math.max((value - none) / (all - none), 0), 1);
/** The same for what goes by its zeros: from 1,000 to 100 is as far as from 100 to 10. */
const zeros = (value: number, none: number, all: number) => slope(Math.log10(Math.max(value, 1)), Math.log10(none), Math.log10(all));
/** Two that take their parts one after the other. */
const both = (a: number, b: number) => a + b - (a * b) / 100;
const share = (value: number) => `${Number(value.toFixed(value < 1 ? 2 : 1))}%`;

/** What takes less than this is not worth a word, and what takes more than that is bad by itself. */
const [LEAST, BAD] = [5, 25];
/** Nobody but somebody who planned it buys all of a curve in so many seconds. */
const BOUGHT_OUT = 2;
/** Above this nobody takes a coin for a safe one. */
const LOOKS_SAFE = 30;
/** What somebody holds takes as much as is worth a word where its figure turns orange, and as much as is bad where it turns red. */
const held = (value: number, [orange, red]: readonly [number, number], most: number) => (value < orange ? 0 : Math.min(LEAST + ((value - orange) / (red - orange)) * (BAD - LEAST), most));
/** In a name stands about how much it is, and in the sentence exactly. */
const about = (value: number) => `${Math.round(value)}%`;

type Take = (weight: number, name: string, says: string) => void;

export function scoreSafety({ defaultFrozen, closeAuthority, forensics = null, market = null, backer = null, ...known }: Facts): SafetyReport {
  const [top10Pct, top1Pct, devPct, snipersPct, locked, transferFeePct] = [known.top10Pct, known.top1Pct, known.devPct, known.snipersPct, known.locked, known.transferFeePct].map((one) => (one === null ? null : roundPct(one)));
  const facts = { ...known, top10Pct, top1Pct, devPct, snipersPct, locked, transferFeePct };
  const found: (SafetyRisk & { weight: number })[] = [];
  let sum = 0;
  const take: Take = (weight, name, says) => {
    if (weight < LEAST) return;
    sum = both(sum, weight);
    found.push({ name, says, bad: weight >= BAD, weight });
  };
  if (backer) take(LEAST, `Backed by ${backer}`, `It is worth what ${backer} keeps for it${facts.freezable ? `, and ${backer} can freeze any wallet` : ""}.`);
  else weigh({ ...facts, defaultFrozen, closeAuthority, forensics, market }, take);
  found.sort((a, b) => b.weight - a.weight);
  const score = Math.round(sum);
  return {
    ...facts,
    // What nobody knows must not look safe.
    score: !backer && score <= LOOKS_SAFE && (market?.money ?? null) === null ? null : score,
    high: market?.top ? { cap: market.top, back: market.back } : null,
    risks: found.slice(0, 8).map(({ name, says, bad }) => ({ name, says, bad })),
    forensics,
  };
}

function weigh({ forensics, market, defaultFrozen, closeAuthority, ...facts }: Facts, take: Take): void {
  // Whether anybody gets out of it again, and whether anybody still wants in.
  const { money = null, only = true, seen = true, cap = null, top = null, hour = null, quiet = null, bonded = false, full = null, failed = null } = market ?? {};
  if (money !== null && only) {
    const weight = 65 * zeros(money, 10_000, 100);
    take(weight, weight >= 45 ? "Pool almost empty" : weight >= 20 ? "Little in the pool" : "Small pool", `All its holders together can get no more than ${dollars(money)} for it.`);
  }
  if (money && only && cap && bonded) {
    // What a pool pays goes down with the square of what is sold into it.
    const falls = (1 - 1 / (1 + (cap * 0.01) / money) ** 2) * 100;
    take(45 * slope(falls, 40, 95), "Low liquidity for its cap", `1% of all coins is worth ${dollars(cap * 0.01)}, and there is ${dollars(money)} in its pools.`);
  }
  if (cap && top && cap < top) {
    const lost = (1 - cap / top) * 100;
    take(45 * slope(lost, 50, 95), lost >= 80 ? "Crashed" : "Well under its top", `It has been worth ${dollars(top)} and is worth ${dollars(cap)} now.`);
  }
  const [still, little] = [quiet === null ? 0 : zeros(quiet, 600, 7_200), hour === null ? 0 : zeros(hour, 1_000, 10)];
  const dead = Math.max(still, little);
  take(35 * dead, dead >= 0.5 ? "Dead market" : "Hardly traded", still > little ? `The last trade was ${age(quiet ?? 0)} ago.` : `Only ${dollars(hour)} was traded in the last hour.`);

  // Who bought together: what they have sold hit everybody, and what they still have can.
  const launch = forensics?.launch ?? null;
  const left = launch ? launch.held + launch.passed : 0;
  if (launch) {
    const now = left < 0.005 ? "They have sold all of it." : `They hold ${share(launch.held)} now${launch.passed >= 0.005 ? `, and ${share(launch.passed)} lies with wallets they sent coins to` : ""}.`;
    take(both(held(left, LIMITS.left, 65), 45 * slope(launch.took - left, 3, 30)), left < launch.took / 10 ? "Bundled and dumped" : `Bundle still holds ${about(left)}`, `${launch.wallets} wallets bundled ${share(launch.took)} of it${launch.later ? "" : " at the launch"}. ${now}`);
  }

  // Who gave it to others so that it looks as if many had bought it. That says as much as a bundle does.
  const { spread = null, alike = null } = forensics ?? {};
  if (spread) {
    const who = spread.maker ? (spread.by > 1 ? "Dev and others" : "Dev") : spread.by > 1 ? `${spread.by} wallets` : "One wallet";
    take(both(held(spread.held, LIMITS.left, 65), 45 * slope(spread.took - spread.held, 3, 30)), `${who} spread it over ${spread.wallets} wallets`,
      `${share(spread.took)} of it was sold in parts, and each time a wallet that never had it bought as much in the same second. Together they hold ${share(spread.held)} now.`);
  }
  if (alike) {
    const [sizes, each] = alike.groups > 1 ? [`${alike.groups} sizes`, "Those of one size hold almost the same."] : ["one size", `Each of them holds about ${share(alike.held / alike.wallets)} of it.`];
    take(45 * slope(alike.held, 10, 40), `${alike.wallets} wallets of ${sizes} hold ${about(alike.held)}`, `${each} So many stakes of one size are rarely chance.`);
  }
  if (full && full.after <= BOUGHT_OUT) take(BAD * (1 - slope(full.ago, DAY, 7 * DAY)), "Bought out at launch", `Its curve was full ${full.after ? `${full.after} ${full.after === 1 ? "second" : "seconds"} after` : "in the same second as"} its first trade.`);

  // Who can sell a lot at once.
  if (forensics) {
    const groups = Math.max(forensics.clusters.length - (launch?.groups ?? 0) - (spread?.groups ?? 0) - (alike?.groups ?? 0), 0);
    const linked = groups ? Math.max(forensics.clusteredPct - left - (spread?.held ?? 0) - (alike?.held ?? 0), 0) : 0;
    take(held(linked, LIMITS.linked, 45), `Linked wallets hold ${about(linked)}`, `${groups} ${groups === 1 ? "group" : "groups"} of linked wallets ${groups === 1 ? "holds" : "hold"} ${share(linked)} of it.`);
    const { count, pct } = forensics.freshWallets;
    take(held(pct, LIMITS.fresh, 30), `Fresh wallets hold ${about(pct)}`, `${count} ${count === 1 ? "wallet that got its" : "wallets that got their"} first SOL less than a day before buying ${count === 1 ? "holds" : "hold"} ${share(pct)} of it.`);
  }
  const { top10Pct, top1Pct, devPct, snipersPct, locked, transferFeePct } = facts;
  if (top10Pct !== null) take(held(top10Pct, LIMITS.top10, 45), `Top 10 hold ${about(top10Pct)}`, `The ten largest wallets hold ${share(top10Pct)} of it.`);
  if (top1Pct !== null) take(held(top1Pct, LIMITS.top1, 45), `One wallet holds ${about(top1Pct)}`, `The largest wallet holds ${share(top1Pct)} of it.`);
  if (devPct !== null) take(held(devPct, LIMITS.maker, 40), `Creator holds ${about(devPct)}`, `The creator still holds ${share(devPct)} of it.`);
  if (snipersPct !== null) take(held(snipersPct, LIMITS.snipers, 30), `Snipers hold ${about(snipersPct)}`, `Those who bought in the first moments hold ${share(snipersPct)} of it.`);

  // What somebody is still allowed to do with it.
  if (facts.permanentDelegate) take(70, "Coins can be taken back", "One address can move or burn the coins of every wallet.");
  if (facts.mintable) take(60, "More can be minted", "Its owner can make as many new ones as they like.");
  if (facts.freezable) take(60, "Can be frozen", "Its owner can freeze any wallet, and then it cannot sell.");
  if (defaultFrozen) take(60, "Starts frozen", "Every new wallet is frozen until its owner says otherwise.");
  if (facts.lockKind === "unlocked" && locked !== null && seen) {
    take(50 * slope(locked, 80, 10), locked < 20 ? "Liquidity can be pulled" : "Liquidity is partly unlocked", `Only ${share(locked)} of the liquidity is locked or burned. The rest can be taken out at any time.`);
  }
  if (facts.transferHook) take(25, "Runs a program", "Another program runs whenever the coin moves, and it can stop that.");
  if (transferFeePct) take(Math.max(45 * slope(transferFeePct, 0, 10), LEAST), `${share(transferFeePct)} tax`, `Every transfer takes ${share(transferFeePct)} of it.`);
  if (facts.mutable) take(LEAST, "Name can change", "Its owner can still change its name, picture and links.");
  if (closeAuthority) take(LEAST, "Mint can be closed", "Its mint can be closed as soon as none of it is left.");

  // Who made it.
  if (failed) take(30 * zeros(failed, 2, 50), "Serial launcher", `Its creator has launched ${failed} other ${failed === 1 ? "coin that never" : "coins that never"} left the curve.`);
  const payer = forensics?.creatorFunder;
  const kinds = [payer?.kind, payer?.grandparentKind];
  const which = kinds.includes("mixer") ? "mixer" : kinds.includes("bridge") ? "bridge" : null;
  if (payer && which) {
    const direct = payer.kind === which;
    const name = (direct ? payer.label : payer.grandparentLabel) ?? `a ${which}`;
    take(which === "mixer" ? 40 : 15, `Creator paid by a ${which}`, direct ? `The creator's first SOL came from ${name}.` : `The creator's first SOL came from a wallet that ${name} paid.`);
  }
}
