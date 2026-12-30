import type { Trade } from "./trades.ts";

// Whom to ask when, and how pages of trades are put together. No clock and no network in here, so the tests can run it.

/** The first hundred coins are asked for this often, the others that often. Milliseconds. */
export const FAST = 4_000;
export const SLOW = 16_000;
/** Jupiter takes this many addresses in one question. */
export const CALL = 100;
/** More coins than this are not followed at a time. */
export const MOST = 500;
const LONGEST = 60_000;

/** How long to wait: `every` when all is well, twice as long after each failure, a minute at most if nothing else is said. */
export const wait = (failed: number, every: number, longest = LONGEST): number => (failed ? Math.max(Math.min(every * 2 ** failed, longest), every) : every);

/** A list of coins somebody wants to see, what matters most first. `slow` ones may be a little old. */
export type Want = { mints: readonly string[]; slow?: boolean };
export type Wanted = { fast: string[]; slow: string[] };

/** All that is wanted by anybody, once. A coin stands where the one who wants it most has put it. */
export function rank(wants: Iterable<Want>): Wanted {
  const places = new Map<string, number>();
  const rest: string[] = [];
  for (const { mints, slow } of wants) {
    if (slow) rest.push(...mints);
    else mints.forEach((mint, place) => places.set(mint, Math.min(place, places.get(mint) ?? place)));
  }
  const order = [...places].sort((a, b) => a[1] - b[1]).map(([mint]) => mint);
  const fast = order.slice(0, CALL);
  const taken = new Set(fast);
  return { fast, slow: [...new Set([...rest, ...order.slice(CALL)])].filter((mint) => !taken.has(mint)).slice(0, MOST - CALL) };
}

/** Three questions may be on their way at a time, one of a kind: a slow answer does not hold up the others. */
export const LANES = ["new", "fast", "slow"] as const;
export type Lane = (typeof LANES)[number];

/** The coins to ask for now, none if there is time. `asked` says when that was done last. */
export function due(lane: Lane, { fast, slow }: Wanted, asked: ReadonlyMap<string, number>, now: number): string[] {
  if (lane === "new") return [...fast, ...slow].filter((mint) => !asked.has(mint)).slice(0, CALL);
  const waited = (mints: string[], ms: number) => mints.filter((mint) => now - (asked.get(mint) ?? now) >= ms);
  const oldest = [...slow].sort((a, b) => (asked.get(a) ?? 0) - (asked.get(b) ?? 0));
  if (!(lane === "fast" ? waited(fast, FAST) : waited(oldest, SLOW)).length) return [];
  // A question that is sent anyway takes along what would be due soon.
  return [...(lane === "fast" ? waited(fast, FAST / 2) : []), ...waited(oldest, SLOW / 2)].slice(0, CALL);
}

/** Trades, newest first, and where the older ones begin. Null as long as nothing is known. */
export type Pages = { trades: Trade[] | null; next: string | null };
/** This many are kept. */
export const KEPT = 1_000;

/** The later one first. The number of a trade is made of its slot, its place in the block and its place in the transaction. */
const later = (a: Trade, b: Trade) => b.at - a.at || b.id.length - a.id.length || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);

function union(had: Trade[], came: Trade[]): Trade[] {
  const ids = new Set(had.map(({ id }) => id));
  const fresh = came.filter(({ id }) => !ids.has(id) && ids.add(id));
  return fresh.length ? [...fresh, ...had].sort(later) : had;
}

/** Whether no trade can be missing between the two. */
export const meet = (had: Pages, came: Pages): boolean => {
  if (!had.trades?.length || !came.next) return true;
  const ids = new Set(had.trades.map(({ id }) => id));
  return came.trades?.some(({ id }) => ids.has(id)) ?? false;
};

const cut = (trades: Trade[], next: string | null): Pages => (trades.length >= KEPT ? { trades: trades.slice(0, KEPT), next: null } : { trades, next });

/** The newest page and what was there. If trades are missing between the two, only the new ones count. */
export function join(had: Pages, came: Pages): Pages {
  if (!came.trades) return had;
  if (!had.trades?.length || !meet(had, came)) return cut(union([], came.trades), came.next);
  const trades = union(had.trades, came.trades);
  return trades === had.trades ? had : cut(trades, had.next);
}

/** Older ones below what was there. */
export const extend = (had: Pages, came: Pages): Pages => cut(union(had.trades ?? [], came.trades ?? []), came.next);
