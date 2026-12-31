import { BAR_MS, BARS, byActivity, byCount, idle, joinLaunches, KEPT, type Launch, type Launches } from "./launch.ts";
import type { Frame } from "./market.ts";

// The coins of the screener, as `/api/list` tells of them: all of them once, and from then on only what is new since the last answer. Every
// server of the site keeps a book about when it saw something first. No clock and no network in here, so the tests can run it.

/** Of all the coins of pump.fun that the node hands out everybody gets this many: the newest, and of the older ones those with the most
 *  transactions lately and ever. Of the other launchpads the engine has made that choice itself. */
export const NEWEST = 100;
const [BUSIEST, MOST_NAMED] = [60, 20];
/** A busy coin stays on the list for so long after it was one of them, so that it does not come and go all the time. */
const STAYS_MS = 45_000;
/** Somebody who heard the last time from another server of the site hears once more what is not older than this. */
const BEHIND_MS = 6_000;
/** After such a silence it is easier to tell everything again. */
const SILENT_MS = 90_000;
/** Of the coins that nobody trades another part is told of in each such time, so that all of them had their turn after the last part. In five
 *  minutes much more goes by than in an hour, and there are fewer parts. */
const PART_MS = 1_500;
const partsOf = (frame: Frame) => (frame === "5m" ? 4 : 10);
/** A coin goes by the first letters of its address, or by all of them if another one begins in the same way. */
const LETTERS = 7;

/** Where a row of the engine has what changes: price, money inside, holders, what the ten largest, the creator and the first buyers have, and how
 *  far it is on its curve. Then when it left that, whether next to nothing is behind the price, and how many there are of it. */
const [PRICE, OWN, LAST] = [4, 5, 20];
const [INSIDE, CHANGING] = [7, [PRICE, 7, 8, 9, 10, 11, 12]];
const [BONDED, THIN, SUPPLY] = [13, 29, 6];
/** The money inside of all its pools is at the end of the row, and there the money inside is that of the first. What a coin is called and when the
 *  engine last missed something of it hardly ever changes, and then the whole row is told again. */
const [ALL_INSIDE, BACK] = [32, 28];
const SELDOM = [1, 2, BACK];
/** Where it has the stretches of time: the change in percent, purchases, sales, dollars in and out, traders. */
const STRETCHES: Record<Frame, number> = { "5m": 22, "1h": 23, "6h": 24, "24h": 25 };
const [SPANS, WIDE] = [Object.values(STRETCHES), 6];

type Row = readonly unknown[];
/** The key of a coin, how many transactions named it, how many came in each of the last bars, and if it was traded the rest of a short row. */
type News = [key: string, named: number, ...rest: unknown[]];
type Links = Record<string, unknown>;
/** Small pictures by the address of the coin, and 1 for one that has to be fetched by itself. */
type Faces = Record<string, string | 1>;

/** What `/api/list` says. `next` goes into the next question. `told` is when the engine wrote the rows, and `since` when it began to count, in
 *  seconds. `followed` is how many coins it knows, and `size` how many are on the list. With `all` nothing else than this is on it. */
export type ListPage = {
  at: number; minute: number; late: number; next: string; told: number; since: number; sol: number | null; followed: number | null; size: number;
  all?: boolean;
  coins: Launch[]; rows: Row[]; links?: Record<string, Links>; unread?: Record<string, unknown>;
  /** Coins that left the list, and those that never were. For somebody who comes from another server `keys` are all that are on it. */
  left?: string[]; gone?: string[]; keys?: string[]; bars?: number; news?: News[];
  /** Pictures that were found since the last answer. They belong to coins that have only just come. */
  faces?: Faces;
};

/** What a server has just read: the coins of the node and of the other launchpads, and the engine's rows. */
export type Read = Pick<ListPage, "at" | "minute" | "late" | "told" | "since" | "sol" | "followed"> & { coins: Launch[]; rows: ReadonlyMap<string, Row>; links: Record<string, Links>; unread: Record<string, unknown>; faces?: Faces };
/** The book of one server: what it read last, and when it first saw that a coin was there, had a row, links, a picture, so many transactions,
 *  this trade. */
export type Book = {
  id: string; began: number; mark: number; now: Read;
  busy: Map<string, number>; came: Map<string, number>; left: Map<string, number>; gone: Map<string, number>;
  known: Map<string, number>; linked: Map<string, number>; faced: Map<string, number>; named: Map<string, [count: number, mark: number]>; traded: Map<string, [text: string, mark: number]>;
};

/** The newest coins, and the busiest of the others. Newest first. */
export function choose(coins: Launch[]): { newest: Launch[]; busiest: Launch[] } {
  const all = coins.toSorted((a, b) => b[0] - a[0]);
  const [older, others] = [all.slice(NEWEST).filter((coin) => !coin[11]), all.slice(NEWEST).filter((coin) => coin[11])];
  return { newest: all.slice(0, NEWEST), busiest: [...new Set([...older.toSorted(byActivity).slice(0, BUSIEST), ...older.toSorted(byCount).slice(0, MOST_NAMED), ...others])] };
}

/** Writes down what was read. The coins of the book are the ones on the list. */
export function note(had: Book | null, read: Read, id: string): Book {
  const [was, coins] = [had?.now.coins ?? [], choose(read.coins)];
  // What the engine says may be a moment older than what the node says, and an engine that is away holds up nobody.
  const behind = read.at - read.told * 1_000;
  const mark = Math.max(read.at - (behind > 0 && behind < SILENT_MS / 6 ? behind : 0), (had?.mark ?? 0) + 1);
  const book: Book = had ? { ...had, mark } : { id, began: mark, mark, now: read, busy: new Map(), came: new Map(), left: new Map(), gone: new Map(), known: new Map(), linked: new Map(), faced: new Map(), named: new Map(), traded: new Map() };
  for (const [, , , mint] of coins.busiest) book.busy.set(mint, mark);
  const chosen = new Set([...coins.newest, ...coins.busiest].map((coin) => coin[3]));
  const list = [...coins.newest, ...read.coins.filter((coin) => !coins.newest.includes(coin) && (chosen.has(coin[3]) || (book.busy.get(coin[3]) ?? -Infinity) > mark - STAYS_MS)).sort((a, b) => b[0] - a[0])];
  const there = new Set(list.map((coin) => coin[3]));

  // One that is as new as the newest hundred and not among them any more was in a block that the network went on without.
  const last = (pad: boolean) => coins.newest.find((coin) => !!coin[11] === pad)?.[0] ?? -Infinity;
  const [oldest, ends] = [coins.newest.at(-1)?.[0] ?? Infinity, [last(false), last(true)]];
  for (const [slot, , , mint, ...rest] of was) {
    if (there.has(mint)) continue;
    (slot >= oldest && slot <= ends[rest[7] ? 1 : 0] ? book.gone : book.left).set(mint, mark);
    for (const map of [book.came, book.known, book.linked, book.faced, book.named, book.traded]) map.delete(mint);
  }
  for (const map of [book.left, book.gone, book.busy]) for (const [mint, at] of map) if (at < mark - 2 * SILENT_MS || (map !== book.busy && there.has(mint))) map.delete(mint);

  // Rows that nobody can read right now are as they were.
  const rows = new Map(list.flatMap(([, , , mint]) => { const row = read.rows.get(mint) ?? had?.now.rows.get(mint); return row ? [[mint, row] as const] : []; }));
  for (const [, , , mint, , , , , count] of list) {
    const row = rows.get(mint);
    if (!book.came.has(mint)) book.came.set(mint, mark);
    if (row && (!book.known.has(mint) || SELDOM.some((i) => had?.now.rows.get(mint)?.[i] !== row[i]))) book.known.set(mint, mark);
    if (read.links[mint] && !book.linked.has(mint)) book.linked.set(mint, mark);
    if (read.faces?.[mint] && !book.faced.has(mint)) book.faced.set(mint, mark);
    if (book.named.get(mint)?.[0] !== count) book.named.set(mint, [count, mark]);
    // In dollars everything moves with SOL, also where nobody trades. One that is paired with another coin moves with that, and every percent counts.
    const trade = row && [row[LAST], row[OWN], Math.round(Math.log(Number(row[PRICE]) / (read.sol || 1)) * 100)].join();
    if (trade !== undefined && book.traded.get(mint)?.[0] !== trade) book.traded.set(mint, [trade, mark]);
  }
  book.now = { ...read, coins: list, rows };
  return book;
}

/** No figure in the table has more digits than this. */
const short = (value: unknown, digits = 3) => (typeof value === "number" && !Number.isInteger(value) ? Number(value.toPrecision(digits)) : value ?? null);
/** Zeros at the end are left out. */
const cut = (all: unknown[]) => all.slice(0, all.findLastIndex((value) => value !== 0) + 1);
const spanOf = (row: Row, column: number) => (Array.isArray(row[column]) ? (row[column] as unknown[]) : []);
const figure = (row: Row, i: number) => (i === INSIDE && row[i] ? Math.max(Number(row[i]), Number(row[ALL_INSIDE]) || 0) : row[i]);

/** All that the table shows of a coin, in the places where the engine's rows have it. */
const whole = (row: Row): unknown[] =>
  Array.from({ length: Math.min(row.length, 31) }, (_, i) =>
    SPANS.includes(i) ? spanOf(row, i).slice(0, WIDE).map((value) => short(value)) : i === OWN || (i > 13 && i < 16) || (i > 19 && i < BACK) ? 0 : short(figure(row, i), i === SUPPLY ? 7 : 4));

/** What may have changed of it, and of the stretches of time all of the one that somebody looks at. */
const brief = (row: Row, frame: Frame): unknown[] => {
  const span = spanOf(row, STRETCHES[frame]);
  const supply = row[SUPPLY] === 1e9 ? 0 : short(row[SUPPLY], 7);
  return [...CHANGING.map((i) => short(figure(row, i), i === PRICE ? 4 : 3)), ...SPANS.map((i) => short(spanOf(row, i)[0])), ...span.slice(1, WIDE).map((value) => short(value)), short(row[BONDED]) ?? 0, row[THIN] ?? 0, supply ?? 0];
};

/** A row with a short one laid over it. */
function patch(row: Row, [...news]: unknown[], frame: Frame): Row {
  const next = [...row];
  const take = () => (news.length ? news.shift() : 0);
  for (const i of CHANGING) next[i] = take();
  for (const i of SPANS) next[i] = [take(), ...spanOf(row, i).slice(1)];
  next[STRETCHES[frame]] = [spanOf(next, STRETCHES[frame])[0], ...Array.from({ length: WIDE - 1 }, take)];
  [next[BONDED], next[THIN]] = [take(), take()];
  next[SUPPLY] = take() || row[SUPPLY];
  return next;
}

const partOf = (mint: string, parts: number) => (mint.charCodeAt(4) + mint.charCodeAt(9) * 7) % parts;

/** What the server with this book says to somebody whose last answer ended with `next`. With `fully` he has looked at another stretch of time, and
 *  with `pictured` he sees the coins as they come. */
export function tell(book: Book, next: string | null, frame: Frame, fully = false, pictured = false): ListPage {
  const { now: { coins, rows, links, unread, faces, ...now }, mark } = book;
  const page = { ...now, next: `${book.id}.${mark}`, size: coins.length };
  const beside = (mints: string[]) => {
    const [its, others] = [links, unread].map((all) => Object.fromEntries(mints.flatMap((mint) => (all[mint] !== undefined ? [[mint, all[mint]]] : []))));
    return { ...(Object.keys(its).length ? { links: its as Record<string, Links> } : {}), ...(Object.keys(others).length ? { unread: others } : {}) };
  };
  const [, id, at] = /^(\w{4})\.(\d{13,15})$/.exec(next ?? "") ?? [];
  const own = id === book.id;
  const from = own ? Number(at) : Number(at) - BEHIND_MS;
  if (!id || from < book.began || mark - from > SILENT_MS) return { ...page, all: true, coins, rows: [...rows.values()].map(whole), ...beside([...rows.keys()]) };

  const since = (all: Map<string, number>, mint: string) => (all.get(mint) ?? 0) > from;
  const bars = Math.min(Math.max(Math.floor(now.at / BAR_MS) - Math.floor(from / BAR_MS), 0) + 1, BARS);
  const [left, gone] = [book.left, book.gone].map((all) => [...all.keys()].filter((mint) => since(all, mint)));
  const taken = new Map<string, number>();
  for (const mint of [...coins.map((coin) => coin[3]), ...left]) taken.set(mint.slice(0, LETTERS), (taken.get(mint.slice(0, LETTERS)) ?? 0) + 1);
  const key = (mint: string) => (taken.get(mint.slice(0, LETTERS)) === 1 ? mint.slice(0, LETTERS) : mint);

  const [turn, parts] = [Math.floor(mark / PART_MS), partsOf(frame)];
  const turns = new Set(Array.from({ length: Math.min(Math.max(turn - Math.floor(from / PART_MS), 0), parts) }, (_, i) => (turn - i) % parts));
  const news = coins.flatMap(([, , , mint, , , , , named, beats]): News[] => {
    if (since(book.came, mint)) return [];
    const row = since(book.known, mint) ? undefined : rows.get(mint);
    const isNamed = (book.named.get(mint)?.[1] ?? 0) > from;
    const market = row && (fully || (book.traded.get(mint)?.[1] ?? 0) > from || turns.has(partOf(mint, parts))) ? brief(row, frame) : [];
    if (!isNamed && !market.length) return [];
    const last = isNamed ? beats.slice(-bars) : [];
    return [[key(mint), isNamed ? named : 0, ...cut([...Array<number>(bars - last.length).fill(0), ...last, ...market])]];
  });
  const fresh = coins.filter((coin) => since(book.known, coin[3])).map((coin) => coin[3]);
  // A picture is long, and whoever misses one asks for it. So nobody hears of one a second time.
  const seen = Object.entries(pictured && faces ? faces : {}).filter(([mint]) => (book.faced.get(mint) ?? 0) > Number(at));
  const said = new Set([...coins.filter((coin) => since(book.linked, coin[3])).map((coin) => coin[3]), ...fresh]);
  return {
    ...page, coins: coins.filter((coin) => since(book.came, coin[3])), rows: fresh.map((mint) => whole(rows.get(mint)!)), ...beside([...said, ...Object.keys(unread)]),
    ...(left.length ? { left: left.map(key) } : {}), ...(gone.length ? { gone } : {}), ...(own ? {} : { keys: coins.map((coin) => key(coin[3])) }), bars, news,
    ...(seen.length ? { faces: Object.fromEntries(seen) } : {}),
  };
}

/** What a browser has heard so far. `there` are the coins that are on the list, and `rows` is what the engine says about all that are here. With
 *  `lacks` somebody spoke of a coin that it does not know, so it has to hear everything again. */
export type List = Launches & Pick<ListPage, "next" | "followed"> & { there: ReadonlySet<string>; rows: ReadonlyMap<string, Row>; lacks: boolean };

/** One more answer, laid over what is there, and the rows that are new in it. `frame` is what was asked for. */
export function joinList(had: List | null, page: ListPage, frame: Frame, got: number): { list: List; rows: Row[] } {
  // One that is older than the last takes nothing back.
  if (had && page.at < had.at) return { list: had, rows: [] };
  const { at, minute, late, next, followed } = page;
  if (!had || page.all) {
    const launches = joinLaunches(had, { at, minute, late, newest: page.coins.slice(0, NEWEST), busiest: page.coins.slice(NEWEST) }, true, got);
    const rows = new Map([...(had?.rows ?? []), ...page.rows.map((row) => [row[0] as string, row] as const)]);
    return { list: { ...launches, next, followed, there: new Set(page.coins.map((coin) => coin[3])), rows, lacks: false }, rows: page.rows };
  }
  const came = new Map(page.coins.map((coin) => [coin[3], coin]));
  const mints = new Map([...had.coins.map((coin) => coin[3]), ...had.there, ...came.keys()].map((mint) => [mint.slice(0, LETTERS), mint]));
  const mintOf = (key: string) => (key.length > LETTERS ? key : (mints.get(key) ?? ""));
  const gone = new Set(page.gone);
  const there = new Set(page.keys ? page.keys.map(mintOf) : [...had.there, ...came.keys()]);
  if (!page.keys) for (const mint of [...(page.left ?? []).map(mintOf), ...gone]) there.delete(mint);
  const [rows, touched] = [new Map(had.rows), [...page.rows]];

  const [bars, news] = [page.bars ?? 1, new Map<string, News>()];
  let lacks = there.size !== page.size || there.has("");
  for (const one of page.news ?? []) {
    const [mint, row] = [mintOf(one[0]), rows.get(mintOf(one[0]))];
    news.set(mint, one);
    if (!there.has(mint)) lacks = true;
    if (one.length <= 2 + bars) continue;
    if (row) touched.push(patch(row, one.slice(2 + bars), frame));
    else lacks = true;
  }
  for (const row of touched) rows.set(row[0] as string, row);

  const mine = new Map(had.coins.map((coin) => [coin[3], idle(coin, had.at, at)]));
  const all = had.coins.flatMap(([, , , mint]): Launch[] => {
    const coin = mine.get(mint)!;
    const [, named = 0, ...tail] = news.get(mint) ?? [];
    if (gone.has(mint) || came.has(mint)) return [];
    if (!named || named < coin[8]) return [coin];
    const beats = [...Array<number>(BARS).fill(0), ...coin[9]].slice(-BARS);
    for (let i = 0; i < bars; i++) beats[BARS - bars + i] = Number(tail[i] ?? 0);
    const first = beats.findIndex((n) => n > 0);
    return [coin.with(8, named).with(9, first < 0 ? [] : beats.slice(first)) as Launch];
  });
  const others = [...came.values()].map((coin) => (coin[8] < (mine.get(coin[3])?.[8] ?? 0) ? mine.get(coin[3])! : coin));
  // A browser keeps the coins that are not on the list any more, up to a number.
  let room = KEPT - there.size;
  const coins = [...others, ...all].sort((a, b) => b[0] - a[0]).filter((coin) => there.has(coin[3]) || room-- > 0);
  const here = new Set(coins.map((coin) => coin[3]));
  for (const mint of rows.keys()) if (!here.has(mint)) rows.delete(mint);
  if (coins.length < there.size) lacks = true;
  const fresh = new Set([...here].filter((mint) => had.came.has(mint) || !mine.has(mint)));
  return { list: { at, minute, late, got, told: at, coins, came: fresh, next, followed, there, rows, lacks }, rows: touched };
}
