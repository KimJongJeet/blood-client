import type { Frame, Market } from "./market.ts";
import { isAddress, list, number, readAll, record, share, text, whole } from "./market-read.ts";

// What other public pages know about a coin: its pools, its risks, what its creator made before. Read with the same care as
// the market, and without a browser, so that the tests can run it.

/** One place where the coin is traded. Dollars are of the last day, `liquidity` is both sides together. Null is what nobody knows. */
export type Pool = { address: string; dex: string; against: string; liquidity: number; volume: number | null; trades: number | null; change: number | null; made: number | null };
/** The deepest pool first. */
export const byDepth = (a: Pool, b: Pool) => b.liquidity - a.liquidity || (b.volume ?? 0) - (a.volume ?? 0);
/** Wallets that traded in the busiest pool, and how many of them bought and sold. Many do both. */
export type People = { traders: number; buyers: number; sellers: number };
export type Pools = { pools: Pool[]; liquidity: number | null; people: Partial<Record<Frame, People>> };

const TIMES = [["5m", "m5"], ["1h", "h1"], ["6h", "h6"], ["24h", "h24"]] as const;

/** Figures come as texts here. */
const figure = (v: unknown, least = 0, most?: number) => number(typeof v === "string" && v.trim() ? Number(v) : v, least, most);
const born = (v: unknown) => {
  const at = typeof v === "string" ? Date.parse(v) : Number.NaN;
  return at >= Date.UTC(2020, 2, 16) && at < Date.now() + 86_400_000 ? at : null;
};

/** The pools of a coin, the deepest first. Pools in which another coin is sold for this one are not among them. */
export function readPools(mint: string, answer: unknown): Pools {
  const page = record(answer);
  const names = new Map(list(page.included).map(record).map((one) => [one.id, record(one.attributes)]));
  const pools = list(page.data).map(record).flatMap((one): Pool[] => {
    const [raw, near] = [record(one.attributes), record(one.relationships)];
    const about = (what: string) => names.get(record(record(near[what]).data).id) ?? {};
    if (record(record(near.base_token).data).id !== `solana_${mint}` || !isAddress(raw.address)) return [];
    const day = record(record(raw.transactions).h24);
    const dex = text(about("dex").name, 30).replace(/\((\w+)\)$/, "$1") || "Pool";
    return [{
      address: raw.address,
      dex: /^pump\.?fun$/i.test(dex) ? "pump.fun curve" : dex,
      against: text(about("quote_token").symbol, 14) || "-",
      liquidity: figure(raw.reserve_in_usd) ?? 0,
      volume: figure(record(raw.volume_usd).h24) ?? 0,
      trades: (whole(day.buys) ?? 0) + (whole(day.sells) ?? 0),
      change: figure(record(raw.price_change_percentage).h24, -100, 1e12),
      made: born(raw.pool_created_at),
    }];
  }).sort(byDepth);
  const busiest = [...pools].sort((a, b) => (b.trades ?? 0) - (a.trades ?? 0))[0]?.address;
  const all = record(record(list(page.data).map(record).map((one) => record(one.attributes)).find(({ address }) => address === busiest)).transactions);
  const people: Pools["people"] = {};
  for (const [frame, key] of TIMES) {
    const { unique_traders, buyers, sellers } = record(all[key]);
    const [traders, bought, sold] = [unique_traders, buyers, sellers].map((n) => whole(n));
    if (traders !== null && bought !== null && sold !== null) people[frame] = { traders, buyers: bought, sellers: sold };
  }
  // A curve that the coin has left is empty.
  const open = pools.filter(({ liquidity }) => liquidity >= 1);
  return { pools: open.length ? open : pools, liquidity: open.length ? open.reduce((sum, { liquidity }) => sum + liquidity, 0) : null, people };
}

/** What a check of the coin has found. `score` goes from 0, nothing to fear, to 100. `locked` is percent of the liquidity. */
export type Checked = { score: number | null; risks: { name: string; says: string; bad: boolean }[]; locked: number | null };

export function readChecked(answer: unknown): Checked {
  const raw = record(answer);
  const risks = list(raw.risks).map(record).flatMap((one) => {
    const name = text(one.name, 60);
    return name ? [{ name, says: text(one.description, 200), bad: one.level === "danger" }] : [];
  });
  return { score: number(raw.score_normalised, 0, 100), risks: risks.slice(0, 8), locked: share(raw.lpLockedPct) };
}

/** What a wallet launched: how many coins, how many of them left their curve, how many are of this week, and the largest. */
export type Maker = { made: number; bonded: number; week: number; coins: Market[] };

export function readMaker(answer: unknown): Maker {
  const raw = record(answer);
  return { made: whole(raw.numCreated) ?? 0, bonded: whole(raw.numMigrated) ?? 0, week: whole(raw.numCreatedInPast7Days) ?? 0, coins: readAll(raw.topTokens, true) };
}

/** What its makers say about a coin, in one paragraph. */
export const readAbout = (answer: unknown): string | null => text(record(record(record(answer).data).attributes).description, 900) || null;
