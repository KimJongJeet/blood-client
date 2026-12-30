import "server-only";
import { KNOWN_TOKENS } from "./known-tokens";
import { readRows } from "./now-price";
import { type Ours, readCoins } from "./ours-read";
import { SOL_MINT } from "./token";
import { isUnpriced, mayHave } from "./unread/merge";
import { rowOf, unreadOf } from "./unread/server";

// The pages of our engine about coins, as every part of this site gets them, so that a coin costs the same wherever it stands.

type Page = { rows: unknown[][] };
const PAGES = new Set(["of", "top", "find"]);

/** So long a page about one coin waits for what lies in the pools that the engine does not read, and a list. */
const [ALONE_MS, LIST_MS] = [4_000, 2_500];
/** So many coins of a list are looked up there, and so many of them that the engine has never heard of. */
const [MOST, MOST_NEW] = [20, 5];

/** What everybody means by a word, before the many coins that only carry the same name. */
function meantBy(word: string): string[] {
  const said = word.trim().toLowerCase().replace(/^\$/, "");
  if (said.length < 2) return [];
  const isIt = (name: string) => name.toLowerCase().replace(/^\$/, "").startsWith(said);
  return KNOWN_TOKENS.filter(({ mint, symbol, name }) => mint !== SOL_MINT && [symbol, name, ...name.split(" ")].some(isIt)).map(({ mint }) => mint);
}

/** Where a coin trades. */
async function readPools(mint: string, seconds: number, stands: boolean) {
  const [text, row] = await Promise.all([readRows(`/market/pools/${mint}`, seconds, stands), readRows(`/market/of/${mint}`, seconds, stands)]);
  if (text === undefined || !row) return text;
  const market = readCoins(JSON.parse(row))?.coins[0]?.market;
  const unread = !market || mayHave(market) ? (await unreadOf([mint], ALONE_MS))[mint] : undefined;
  return unread === undefined ? text : JSON.stringify({ ...(text ? JSON.parse(text) : { pools: [] }), unread });
}

/**
 * A page of the engine, asked for at most once in `seconds`. With `stands` the last good one stands in while the engine is away. Pages with
 * rows of coins, or with the pools of one, have `unread` beside them: the pools that the engine does not read, which `readCoins` and
 * `readOurPools` count in.
 */
export async function readPage(path: string, seconds: number, stands = false): Promise<string | null | undefined> {
  const [, , what, asked = ""] = path.split("/");
  if (what === "pools") return readPools(asked, seconds, stands);
  const meant = what === "find" ? meantBy(decodeURIComponent(asked)) : [];
  const [text, first] = await Promise.all([readRows(path, seconds, stands), meant.length ? readRows(`/market/of/${meant.join(",")}`, seconds, stands) : null]);
  if (!text || !PAGES.has(what)) return text;

  const page = JSON.parse(text) as Page;
  const rows = new Map([...(first ? (JSON.parse(first) as Page).rows : []), ...page.rows].map((row) => [row[0] as string, row]));
  const wanted = what === "of" ? asked.split(",") : meant;
  const absent = wanted.filter((mint) => mint !== SOL_MINT && !rows.has(mint)).slice(0, MOST_NEW);
  // Nearly all that the engine has no price for are dead, so in a long list only those are looked up that somebody has asked for.
  const isOpen = ({ market }: Ours) => isUnpriced(market) && (market.price !== null || wanted.includes(market.mint));
  const open = (readCoins({ ...page, rows: [...rows.values()] })?.coins ?? []).filter(isOpen).map(({ market }) => market.mint);
  const unread = await unreadOf([...absent, ...open].slice(0, MOST), what === "of" && wanted.length === 1 ? ALONE_MS : LIST_MS);
  if (!meant.length && !Object.keys(unread).length) return text;

  await Promise.all(absent.map(async (mint) => unread[mint] && rows.set(mint, await rowOf(mint, unread[mint].supply))));
  const order = new Set([...meant.filter((mint) => rows.has(mint)), ...rows.keys()]);
  return JSON.stringify({ ...page, rows: [...order].map((mint) => rows.get(mint)), unread });
}
