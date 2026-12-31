import type { CreatorFunderSummary, ForensicsBucket, ForensicsNode, ForensicsReport, HolderRole } from "../forensics-read.ts";
import { AT_ONCE, type Bubble, type Group, isAlike, type Picture, type Stake, type Tie } from "./judge.ts";
import { whoIs } from "./known.ts";

export { AT_ONCE };

// The same picture in the shape that the risk, the trades, the early buyers and the wallet's card read, so that all of the page
// says the same as the map.

const DAY = 86_400;
/** Whoever reads this wants the ones who matter, not three hundred. */
const MOST = 80;
/** For so many seconds after its first block somebody still counts as early. */
const EARLY = 60;
const KIND = { tx: "bundle", bundle: "bundle", side: "sync", coins: "transfer", spread: "transfer", money: "transfer", funder: "funder", size: "sync" } as const satisfies Record<Tie, string>;

/** Its first SOL came less than a day before it bought, or before the launch if nobody knows when it bought. Null if nobody knows who paid. */
export function isNew({ funder, first }: Bubble, launch: Picture["launch"]): boolean | null {
  const from = first ?? launch?.at ?? null;
  return funder?.at == null || from === null ? null : funder.at > from - DAY;
}

/** The wallets that are new, and what they hold. Null if nobody can tell. */
export function newOnes({ bubbles, launch }: Picture): { wallets: string[]; held: number } | null {
  const known = bubbles.filter((one) => isNew(one, launch) !== null);
  const them = known.filter((one) => isNew(one, launch) && (one.held ?? 0) > 0);
  return known.length ? { wallets: them.map(({ address }) => address), held: them.reduce((sum, { held }) => sum + (held ?? 0), 0) } : null;
}

/** What was bought in bundles, at the launch and ever since, by how many, and what these have now. Zero if nobody did, and null if nobody can tell. */
export function bundledOf({ groups, searched }: Picture): Stake | null {
  const proven = groups.filter((group) => group.proven);
  const all = (of: (group: Group) => number) => proven.reduce((sum, group) => sum + of(group), 0);
  return proven.length || searched ? { wallets: all(({ buyers }) => buyers), took: all(({ took }) => took), held: all(({ held }) => held) } : null;
}

/** What the ten largest have, the largest alone, the creator, and those who were there at once, in percent of the supply. Pools, locks and
 *  pump.fun's agent are none of them. Null is not known. `listed`: more of it lies on exchanges than in pools. */
export function standingOf({ bubbles, places, snipers, makerHeld }: Picture): { top10: number; top1: number; maker: number | null; snipers: number | null; listed: boolean } {
  const all = (some: readonly Bubble[]) => some.reduce((sum, { held }) => sum + (held ?? 0), 0);
  const [onExchanges, inPools] = (["exchange", "pool"] as const).map((kind) => places.reduce((sum, one) => sum + (one.kind === kind ? one.share : 0), 0));
  return {
    top10: all(bubbles.slice(0, 10)),
    top1: bubbles[0]?.held ?? 0,
    maker: makerHeld ?? null,
    snipers: snipers?.held ?? null,
    listed: onExchanges > inPools,
  };
}

/** From so many percent of the supply on a figure turns orange, and from so many on red. The risk counts from the same places, so that
 *  it never says that there is nothing while a figure above it is red. */
export const LIMITS = { top10: [35, 55], top1: [13, 24], maker: [5, 15], snipers: [10, 25], left: [2, 8], linked: [6, 15], fresh: [10, 20] } as const;

const round = (share: number) => Math.min(Math.round(Math.max(share, 0) * 1000) / 1000, 100);

export function asReport(picture: Picture): ForensicsReport {
  const { groups, bubbles, links, launch, pace, origin } = picture;
  const number = new Map(groups.map(({ id }, i) => [id, i + 1]));
  const groupOf = (one: Bubble): Group | null => groups.find(({ id }) => id === one.group) ?? null;
  const bucket = (them: readonly Bubble[]): ForensicsBucket => ({ count: them.length, pct: round(them.reduce((sum, { held }) => sum + (held ?? 0), 0)), wallets: them.map(({ address }) => address) });

  const isEarly = ({ late }: Bubble) => late !== null && late * pace <= EARLY;

  const got = new Map<string, number>();
  for (const { to, tie, coins } of links) if (tie === "coins") got.set(to, (got.get(to) ?? 0) + (coins ?? 0));
  const together = bubbles.filter(({ took, group }) => took > 0 && group);
  const atLaunch = together.filter((one) => groupOf(one)?.launch);
  const later = together.filter((one) => !groupOf(one)?.launch);
  const hidden = bubbles.filter(({ address, took }) => took === 0 && got.has(address));
  const fresh = newOnes(picture);
  const isFresh = new Set(fresh?.wallets);

  const rolesOf = (one: Bubble): HolderRole[] => {
    const roles: HolderRole[] = one.maker ? ["creator"] : [];
    if (atLaunch.includes(one)) roles.push("bundler");
    if (later.includes(one)) roles.push("delayed");
    if (hidden.includes(one)) roles.push("hidden");
    if (isFresh.has(one.address)) roles.push("fresh");
    if (one.group && !roles.length) roles.push("cluster");
    return roles;
  };
  const nodeOf = (one: Bubble): ForensicsNode => {
    const known = one.funder && whoIs(one.funder.address);
    return {
      address: one.address,
      pct: round(one.held ?? 0),
      roles: rolesOf(one),
      clusterId: one.group ? (number.get(one.group) ?? null) : null,
      funder: one.funder?.address ?? null,
      funderLabel: known?.label ?? null,
      funderKind: one.funder ? (known?.kind ?? "wallet") : null,
      fundedAt: one.funder?.at ?? null,
      fundedSol: one.funder?.sol ?? null,
      slotDelta: isEarly(one) ? one.late : null,
      buys: one.buys ?? 0,
      sells: one.sells ?? 0,
      receivedPct: round(got.get(one.address) ?? 0),
    };
  };
  // Whoever is in a group comes first, then the early ones, then the largest.
  const rank = (one: Bubble) => (one.group ? 0 : isEarly(one) ? 1 : 2);
  const nodes = bubbles.filter(({ held }) => held !== null).map((one, i) => ({ one, i })).sort((a, b) => rank(a.one) - rank(b.one) || a.i - b.i).slice(0, MOST).map(({ one }) => nodeOf(one));

  const proven = groups.filter((group) => group.proven);
  const theirs = bubbles.filter((one) => groupOf(one)?.proven);
  const all = <T,>(some: readonly T[], of: (one: T) => number | null) => round(some.reduce((sum, one) => sum + (of(one) ?? 0), 0));
  const [buyers, kept] = [theirs.filter(({ took }) => took > 0), theirs.filter(({ took }) => took === 0)];
  const [spread, alike] = [groups.filter((group) => group.spread && !group.proven), groups.filter(isAlike)];
  const clustered = round(groups.reduce((sum, { held }) => sum + held, 0));
  return {
    birthSlot: launch?.slot ?? null,
    analyzedHolders: bubbles.length,
    block0Bundlers: bucket(atLaunch),
    delayedBundlers: bucket(later),
    hiddenSplits: bucket(hidden),
    freshWallets: fresh ? { count: fresh.wallets.length, pct: round(fresh.held), wallets: fresh.wallets } : bucket([]),
    bridgeFunded: bucket(bubbles.filter(({ funder }) => funder && ["bridge", "mixer"].includes(whoIs(funder.address)?.kind ?? ""))),
    clusteredPct: clustered,
    cabalPct: clustered,
    launch: proven.length ? { groups: proven.length, wallets: buyers.length, took: all(buyers, ({ took }) => took), held: all(buyers, ({ held }) => held), passed: all(kept, ({ held }) => held), ...(proven.some((group) => !group.launch) ? { later: true } : {}) } : null,
    spread: spread.length ? { groups: spread.length, by: all(spread, (one) => one.spread!.by), wallets: all(spread, (one) => one.spread!.others), took: all(spread, (one) => one.spread!.share), held: all(spread, ({ held }) => held), maker: spread.some((one) => one.spread!.maker) } : null,
    alike: alike.length ? { groups: alike.length, wallets: all(alike, ({ wallets }) => wallets.length), held: all(alike, ({ held }) => held) } : null,
    clusters: groups.map((group, i) => ({
      id: i + 1,
      kind: KIND[group.ties[0]],
      label: group.name,
      root: group.payers[0]?.wallets > 1 ? group.payers[0].address : null,
      rootLabel: group.payers[0]?.wallets > 1 ? group.payers[0].name : null,
      wallets: group.wallets,
      totalPct: round(group.held),
      count: group.wallets.length,
    })),
    nodes,
    edges: links.flatMap(({ from, to, tie, coins, sol }) => {
      const seated = (id: string) => bubbles.some(({ address }) => address === id);
      return seated(from) && seated(to) ? [{ from, to, kind: KIND[tie], label: tie, sol, pct: coins, directed: true }] : [];
    }).slice(0, 160),
    creatorFunder: payerOf(origin),
  };
}

/** Who paid the creator, and the one behind that purse, if it is somebody whom everybody knows. */
function payerOf([first, ...rest]: Picture["origin"]): CreatorFunderSummary | null {
  if (!first) return null;
  const known = whoIs(first.address);
  const behind = known ? null : (rest.find(({ address }) => whoIs(address)) ?? rest[0] ?? null);
  const name = behind && whoIs(behind.address);
  return {
    address: first.address, label: known?.label ?? null, kind: known?.kind ?? "wallet", fundedSol: first.sol, fundedAt: first.at,
    grandparent: behind?.address ?? null, grandparentLabel: name?.label ?? null, grandparentKind: behind ? (name?.kind ?? "wallet") : null,
  };
}
