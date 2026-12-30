import "server-only";
import { KNOWN_TOKENS, knownToken } from "./known-tokens";
import { readRows } from "./now-price";
import { type Ours, readCoins } from "./ours-read";
import { SOL_MINT } from "./token";
import { isUnpriced, mayHave } from "./unread/merge";
import { isFound, nameOf, rowOf, unreadOf } from "./unread/server";

// The pages of our engine about coins, as every part of this site gets them, so that a coin costs the same wherever it stands.

type Page = { rows: unknown[][] };
const PAGES = new Set(["of", "top", "find"]);

/** So long a page about one coin waits for what lies in the pools that the engine does not read, and a list. */
const [ALONE_MS, LIST_MS] = [4_000, 2_500];
/** For so many coins of a list somebody searches for such pools at a time. */
const MOST = 30;
/** Where a row has the name and the symbol of its coin, what it costs, and when somebody last traded it. */
const [NAME, SYMBOL, PRICE, LAST] = [1, 2, 4, 20];

/** Which of the coins without a price come first: those that everybody knows, those with a price out of a pool that is as good as
 *  empty, those that are still traded, and those that the engine has never heard of. Nearly all others are dead. */
const turnOf = (mint: string, row: unknown[] | undefined) => (knownToken(mint) ? 0 : !row ? 3 : row[PRICE] ? 1 : row[LAST] ? 2 : 4);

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
  const absent = wanted.filter((mint) => mint !== SOL_MINT && !rows.has(mint));
  // Of those that nobody has asked for by name only the ones with a price are looked up.
  const isOpen = ({ market }: Ours) => isUnpriced(market) && (market.price !== null || wanted.includes(market.mint));
  const open = (readCoins({ ...page, rows: [...rows.values()] })?.coins ?? []).filter(isOpen).map(({ market }) => market.mint);
  const turns = [...absent, ...open].sort((a, b) => turnOf(a, rows.get(a)) - turnOf(b, rows.get(b)));
  const patience = what === "of" && wanted.length === 1 ? ALONE_MS : LIST_MS;
  // Where the pools of a coin are is known for a while, so with every look at a long list the search gets on.
  let left = MOST;
  const unread = await unreadOf(turns.filter((mint) => isFound(mint) || left-- > 0), patience);
  for (const mint of absent) if (unread[mint]) rows.set(mint, rowOf(mint, unread[mint].supply));
  // The engine has not read what every old coin is called.
  const bare = [...rows].filter(([, row]) => !row[NAME] && !row[SYMBOL]).slice(0, MOST);
  if (!meant.length && !Object.keys(unread).length && !bare.length) return text;

  await Promise.all(bare.map(async ([mint, row]) => {
    const called = await nameOf(mint, patience);
    if (called) rows.set(mint, row.with(NAME, called.name).with(SYMBOL, called.symbol));
  }));
  const order = new Set([...meant.filter((mint) => rows.has(mint)), ...rows.keys()]);
  return JSON.stringify({ ...page, rows: [...order].map((mint) => rows.get(mint)), unread });
}
