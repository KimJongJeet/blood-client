import type { Picture } from "./judge.ts";
import { long } from "./words.ts";

// What everybody had at any moment since the launch, out of the trades and the coins that one sent the other.

type Step = readonly [at: number, wallet: string, share: number];
/** `from` and `to` are the first and the last moment that is known, and `start` is what they had at the first one. `whole`: that was the launch. */
export type Past = { from: number; to: number; whole: boolean; start: ReadonlyMap<string, number>; steps: readonly Step[] };

/** Whether every trade since the first one is in the list. If not, the most that somebody had is at least what the list says. */
export const isListed = ({ launch, movesSince }: Pick<Picture, "launch" | "movesSince">) => launch !== null && movesSince !== null && movesSince <= launch.at + 1;

/** Null if too little is known of it. */
export function pastOf({ moves, movesSince, movesUntil, launch, bubbles, links, at }: Picture): Past | null {
  if (movesSince === null || moves.length < 2) return null;
  const whole = isListed({ launch, movesSince });
  const from = whole ? launch!.at : movesSince;
  const to = movesUntil ?? at;
  const steps = moves.map(([who, at, share]): Step => [at, bubbles[who].address, share]);
  for (const { tie, from: giver, to: taker, coins, at } of links) if (tie === "coins" && at !== null && coins) steps.push([at, giver, -coins], [at, taker, coins]);
  steps.sort((a, b) => a[0] - b[0]);
  // Where the books begin later than the coin, they had what is left if all that came after is taken away again.
  const start = new Map<string, number>();
  if (!whole) {
    for (const { address, held } of bubbles) if (held !== null) start.set(address, held);
    for (const [when, wallet, share] of steps) if (when > from && start.has(wallet)) start.set(wallet, start.get(wallet)! - share);
  }
  return to > from ? { from, to, whole, start, steps } : null;
}

/** What each of them had at that moment, in percent of the supply. */
export function sharesAt({ start, steps }: Past, moment: number): Map<string, number> {
  const has = new Map(start);
  for (const [at, wallet, share] of steps) {
    if (at > moment) break;
    has.set(wallet, (has.get(wallet) ?? 0) + share);
  }
  for (const [wallet, share] of has) if (share < 0) has.set(wallet, 0);
  return has;
}

/** Most of it happens in the first minutes, so these get most of the room. A place goes from 0 to 1. */
const UNIT = 5;
const room = ({ from, to }: Past) => Math.log1p((to - from) / UNIT);
export const placeAt = (past: Past, moment: number) => Math.min(Math.max(Math.log1p(Math.max(moment - past.from, 0) / UNIT) / room(past), 0), 1);
export const momentAt = (past: Past, place: number) => past.from + Math.expm1(place * room(past)) * UNIT;

const MARKS: readonly [after: number, says: string][] = [[10, "10 s"], [60, "1 min"], [600, "10 min"], [3600, "1 h"], [21_600, "6 h"], [86_400, "1 day"], [604_800, "7 days"], [2_592_000, "30 days"]];
/** Where on the way it says how late it is: far enough from one another and from both ends. */
export function marksOf(past: Past, apart: number): { place: number; says: string }[] {
  const marks: { place: number; says: string }[] = [];
  for (const [after, says] of MARKS) {
    const place = placeAt(past, past.from + after);
    if (place - (marks[marks.length - 1]?.place ?? 0) >= apart && place <= 1 - apart * 0.8) marks.push({ place, says });
  }
  return marks;
}

/** How late it is there, in words. */
export function momentSays(past: Past, place: number, now: number): string {
  if (place >= 1) return "Now";
  const moment = momentAt(past, place);
  if (!past.whole) return `${long(now - moment)} ago`;
  return moment - past.from < 1 ? "The launch" : `${long(moment - past.from)} after the launch`;
}

/** What each group had together at so many places on the way, the last of which is now. */
export function bandsOf(past: Past, groups: Picture["groups"], places: number): number[][] {
  const has = new Map(past.start);
  let next = 0;
  const bands = groups.map(() => [] as number[]);
  for (let i = 0; i < places; i++) {
    const moment = momentAt(past, i / (places - 1));
    for (; next < past.steps.length && past.steps[next][0] <= moment; next++) has.set(past.steps[next][1], (has.get(past.steps[next][1]) ?? 0) + past.steps[next][2]);
    groups.forEach(({ wallets, held }, j) => bands[j].push(i === places - 1 ? held : wallets.reduce((sum, one) => sum + Math.max(has.get(one) ?? 0, 0), 0)));
  }
  return bands;
}
