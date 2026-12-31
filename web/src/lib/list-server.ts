import "server-only";
import { randomUUID } from "node:crypto";
import { after } from "next/server";
import { facesHere, prepareFaces } from "./face-server";
import { readLaunches } from "./launches-server";
import { linksOf } from "./links-server";
import { type Book, choose, type ListPage, note, tell } from "./list";
import type { Frame } from "./market";
import { readPage } from "./market-page";
import { readMarket } from "./node";
import { inTime } from "./patience";

// Reads what the screener lists, for everybody together and at most once a second, and keeps the book of it. See `lib/list.ts`.

const EVERY_MS = 1_000;
/** So many coins go into one question to the engine, and nobody waits longer than this for its rows, or for its numbers: then those of the last
 *  time stand. */
const [ROWS, ROWS_MS, STATE_MS] = [64, 700, 300];
/** After this somebody gets the list as it was the last time, but not one that nobody has asked for in a while. */
const [LATE_MS, LATEST_MS, OLD_MS] = [1_200, 8_000, 10_000];
/** So many of the newest coins have their pictures looked for before somebody asks for them. */
const FACES = 40;

type Rows = { at: number; since: number; sol: number | null; rows: unknown[][]; unread?: Record<string, unknown> };

/** One for all routes of this server, which may each have a copy of this file. */
const home = globalThis as { bloodList?: { id: string; book: Book | null; asked: number; reading: Promise<unknown> | null } };
const mine = (home.bloodList ??= { id: randomUUID().slice(0, 4), book: null, asked: -Infinity, reading: null });

const rowsOf = async (path: string): Promise<Rows | null> => {
  const text = await inTime(readPage(path, 1), ROWS_MS, undefined);
  return text ? (JSON.parse(text) as Rows) : null;
};

async function read() {
  const [launches, fresh, state] = await Promise.all([readLaunches(), rowsOf("/market/new"), inTime(readMarket("/market/state", 5), STATE_MS, null)]);
  if (!launches) return;
  const had = mine.book?.now;
  const { newest, busiest } = choose(launches.coins);
  const there = new Set(fresh?.rows.map(([mint]) => mint));
  const lack = [...new Set([...newest, ...busiest, ...(had?.coins ?? [])].map((coin) => coin[3]))].filter((mint) => !there.has(mint)).sort();
  const parts = Array.from({ length: Math.ceil(lack.length / ROWS) }, (_, i) => lack.slice(i * ROWS, (i + 1) * ROWS));
  const pages = [fresh, ...(await Promise.all(parts.map((some) => rowsOf(`/market/of/${some.join(",")}`))))].filter((page) => page !== null);
  const coins = Number((state ? (JSON.parse(state) as { coins?: unknown }) : {}).coins);
  const faces = newest.slice(0, FACES).map((coin) => coin[3]);
  after(() => prepareFaces(faces));
  mine.book = note(mine.book, {
    ...launches,
    // The oldest of them counts, so that nothing in between is missed.
    told: pages.length ? Math.min(...pages.map(({ at }) => at)) : (had?.told ?? 0),
    since: pages[0]?.since ?? had?.since ?? 0,
    sol: pages[0]?.sol ?? had?.sol ?? null,
    followed: coins || had?.followed || null,
    rows: new Map(pages.flatMap(({ rows }) => rows.map((row) => [row[0] as string, row] as const))),
    unread: Object.assign({}, ...pages.map(({ unread }) => unread)),
    links: linksOf([...newest, ...busiest].map((coin) => coin[3])),
    faces: facesHere(faces),
  }, mine.id);
}

/** What is new for somebody whose last answer ended with `next`, or all of it. Null if the node cannot be reached. */
export async function readList(next: string | null, frame: Frame, fully: boolean, pictured: boolean): Promise<ListPage | null> {
  // One after the other, because each goes on where the last one ended.
  if (!mine.reading && Date.now() - mine.asked >= EVERY_MS) {
    mine.asked = Date.now();
    const failed = (error: unknown) => {
      console.error("The list begins a new book", error);
      mine.book = null;
    };
    mine.reading = read().catch(failed).finally(() => (mine.reading = null));
  }
  if (mine.reading) await inTime(mine.reading, mine.book && Date.now() - mine.book.now.at < OLD_MS ? LATE_MS : LATEST_MS, undefined);
  return mine.book && tell(mine.book, next, frame, fully, pictured);
}
