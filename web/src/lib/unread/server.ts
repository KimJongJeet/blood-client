import "server-only";
import { PublicKey } from "@solana/web3.js";
import { readFromChain } from "../about-server";
import { bloodFullestAccounts, bloodGetAccountInfo, bloodGetMultipleAccounts, bloodReadQuoteAccounts, decodeMintSupplyBytes } from "../blood-chain";
import { programLabel } from "../explorer-read";
import type { Picture } from "../forensics/judge";
import { knownToken } from "../known-tokens";
import { lastGood } from "../last-good";
import { solNow } from "../now-price";
import { inTime } from "../patience";
import { bytesOf } from "../rpc";
import { depth, type Unread, type UnreadPool } from "./merge";
import { PROGRAMS, type Spot, spotOf, stockOf } from "./pools";

/** So many of the accounts with a coin are looked at, the fullest ones, and so many of the pools that some of them belong to. */
const [LOOKED_AT, MOST] = [300, 12];
/** Which pools there are hardly ever changes, and what lies in them does with every block. */
const [FOUND_MS, FAILED_MS, READ_MS] = [600_000, 5_000, 2_000];
const KEPT = 500;

/** The answers to a question about a coin, each good for as long as `lasts` says, and the same for everybody who asks meanwhile. */
function kept<T, More extends unknown[]>(ask: (mint: string, ...more: More) => Promise<T>, lasts: number) {
  const all = new Map<string, { until: number; answer: Promise<T> }>();
  return (mint: string, ...more: More): Promise<T> => {
    const had = all.get(mint);
    if (had && had.until > Date.now()) return had.answer;
    const one = { until: Date.now() + lasts, answer: ask(mint, ...more) };
    one.answer.catch(() => (one.until = Date.now() + Math.min(lasts, FAILED_MS)));
    all.delete(mint);
    if (all.size >= KEPT) all.delete(all.keys().next().value!);
    all.set(mint, one);
    return one.answer;
  };
}

type Found = { spots: Spot[]; supply: number; decimals: number };

/** The pools of a coin that the engine does not read: among these addresses if somebody knows them, or among those with the most of it. */
const find = kept(async (mint: string, among?: readonly string[]): Promise<Found | null> => {
  const { value } = await bloodGetAccountInfo(mint, "once");
  const coin = value && decodeMintSupplyBytes(value.owner, bytesOf(value));
  if (!coin) return null;
  const owners = among ?? (await bloodFullestAccounts(mint, value.owner, LOOKED_AT)).accounts.map(({ owner }) => owner);
  const places = [...new Set(owners)].filter((owner) => !PublicKey.isOnCurve(owner));
  const accounts = places.length ? (await bloodGetMultipleAccounts(places, "once")).value : [];
  if (accounts.includes(undefined)) throw new Error("Not all of its owners can be read right now");
  const spots = places.flatMap((address, i) => (accounts[i] && spotOf(mint, address, accounts[i].owner, bytesOf(accounts[i]))) || []);
  return { spots: spots.slice(0, MOST), supply: Number(coin.amount) / 10 ** coin.decimals, decimals: coin.decimals };
}, FOUND_MS);

/** The pools of a coin that the engine does not read, with all that lies in them at one moment, the deepest first. Null if there are
 *  none, and it throws if nobody can tell. */
export const readUnread = kept(async (mint: string, among?: readonly string[]): Promise<Unread | null> => {
  const found = await find(mint, among);
  if (!found?.spots.length) return null;
  const [{ value }, sol] = await Promise.all([bloodReadQuoteAccounts(found.spots.flatMap(({ accounts }) => accounts)), solNow()]);
  if (!sol || value.includes(undefined)) throw new Error("These pools cannot be read right now");
  const pools = found.spots.flatMap((spot, i) => {
    const its = value.slice(i * 3, i * 3 + 3).flatMap((one) => (one ? [{ owner: one.owner, data: bytesOf(one) }] : []));
    return (its.length === 3 && stockOf(spot, its, found.decimals, sol)) || [];
  });
  return { supply: found.supply, pools: pools.sort((a, b) => depth(b) - depth(a)) };
}, READ_MS);

/** Until somebody can tell, a coin has no price for this long. After that the engine's own numbers have to do. */
const PATIENCE_MS = 8_000;
const waiting = new Map<string, number>();
/** What was there a moment ago stands in for an answer that is late. */
const last = lastGood<Unread | null>((unread) => unread !== null);

/** These pools of several coins, for whoever waits `ms` at most. A coin without any is left out, and null stands for nobody can tell right now. */
export async function unreadOf(mints: string[], ms: number): Promise<Record<string, Unread | null>> {
  const said = await Promise.all(mints.map(async (mint): Promise<[string, Unread | null] | null> => {
    const unread = await last(mint, async () => {
      const now = await inTime(readUnread(mint), ms, undefined);
      if (now === undefined) throw new Error("Nobody can tell in time");
      return now;
    }).catch(() => undefined);
    if (unread !== undefined) {
      waiting.delete(mint);
      return unread && [mint, unread];
    }
    const since = waiting.get(mint) ?? Date.now();
    if (waiting.size >= KEPT) waiting.clear();
    waiting.set(mint, since);
    return Date.now() - since < PATIENCE_MS ? [mint, null] : null;
  }));
  return Object.fromEntries(said.filter((one) => one !== null));
}

const named = kept(async (mint: string) => {
  const { meta, failed } = await readFromChain(mint, new PublicKey(mint));
  if (failed) throw new Error("Its name cannot be read right now");
  return meta;
}, FOUND_MS);
/** A coin that the engine has never seen a trade of, as one of its rows. */
export async function rowOf(mint: string, supply: number): Promise<unknown[]> {
  const about = knownToken(mint) ?? (await named(mint).catch(() => null));
  return [mint, about?.name, about?.symbol, 0, null, null, supply];
}

const NAMES = new Set(PROGRAMS.map(programLabel));
/** These pools of a coin whose largest owners somebody has listed already. */
export async function unreadIn({ mint, places }: Picture): Promise<UnreadPool[]> {
  const among = places.flatMap(({ address, kind, name }) => (kind === "pool" && NAMES.has(name) ? [address] : []));
  return (among.length && (await readUnread(mint, among))?.pools) || [];
}
