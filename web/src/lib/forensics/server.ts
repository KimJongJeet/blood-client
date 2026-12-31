import "server-only";
import { askHeld, readHeldBy } from "../holders-server";
import { list, number, record } from "../market-read";
import { readMarket } from "../node";
import { readBooks } from "./books";
import { holdingOf } from "./holdings";
import { firstIn, isAlike, judge, type Picture } from "./judge";
import { strangersIn } from "./strangers-server";
import { booksOfToday } from "./today";

// The picture of who belongs together, out of our own engine's books and our own state server's accounts.

/** A picture is good for so long. Whoever asks for it meanwhile gets the same. */
const FRESH_MS = 8_000;
/** While the engine is away the last one stands in for this long. */
const STANDS_MS = 600_000;
const KEPT = 200;
/** The state server takes so many names at once. */
const ASKED = 100;

const kept = new Map<string, { at: number; picture: Picture | null; asking: Promise<Picture | null | undefined> | null }>();

function parse(text: string | null | undefined): unknown {
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
}

/** The books out of the older pages, until the engine has the new one. */
async function olderBooks(mint: string) {
  const [forensics, of, ...pages] = await Promise.all([
    readMarket(`/market/forensics/${mint}`, 5),
    readMarket(`/market/of/${mint}`, 5),
    ...[100, 200, 300].map((upto) => readMarket(`/market/trades/${mint}/${upto}`, 30)),
  ]);
  if (forensics === undefined) return undefined;
  // Trade number 0 is the first one ever, and they come the last one first.
  const rows = pages.flatMap((page, i) => list(record(parse(page)).trades).filter((row) => Number(list(row)[0]) >= i * 100).reverse());
  const whole = record(parse(forensics)).whole === 1 && Number(list(rows[0])[0]) === 0;
  const coin = list(list(record(parse(of)).rows)[0]);
  return booksOfToday(mint, parse(forensics), whole ? rows : [], number(coin[4]) || null, rows.length < 300);
}

async function draw(mint: string): Promise<Picture | null | undefined> {
  const [page, held] = await Promise.all([readMarket(`/market/bundles/${mint}`, 5), readHeldBy(mint).catch(() => null)]);
  const known = readBooks(parse(page)) ?? (await olderBooks(mint));
  // Who holds a coin can be told even if the engine never saw a trade of it.
  const books = known === null && held?.supply ? booksOfToday(mint, { at: Math.floor(Date.now() / 1000), supply: held.supply, wallets: [] }, [], null, false) : known;
  if (!books) return books;
  const holdings = held?.owners.map(holdingOf) ?? books.traders.flatMap(({ wallet, held }) => (held ? [holdingOf({ address: wallet, coins: held, kind: "wallet", name: null })] : [])).sort((a, b) => b.coins - a.coins);
  const strangers = await strangersIn(books, holdings);
  const picture = judge(books, holdings, held?.exact, strangers);
  // On the map the books stand in for the accounts, but what only they give the creator is no reason to warn of anybody.
  if (!held) return { ...picture, makerHeld: null };
  // Whoever belongs to a group and is not among the largest is asked for by name, and so are the creator and those who were there at once,
  // whatever the books say that they have.
  const among = new Set(holdings.map(({ address }) => address));
  const named = new Set([...picture.bubbles.map(({ address }) => address), ...(picture.maker ? [picture.maker] : []), ...firstIn(books)]);
  const missing = held.exact ? [] : [...named].filter((address) => !among.has(address));
  const parts = Array.from({ length: Math.ceil(missing.length / ASKED) }, (_, i) => missing.slice(i * ASKED, (i + 1) * ASKED));
  const more = (await Promise.all(parts.map(async (part) => {
    const answer = await askHeld(mint, `owners=${part.join()}`).catch(() => null);
    const their = answer && new Map(answer.owners.map((one) => [one.address, one.coins]));
    return their ? part.map((address) => ({ address, coins: their.get(address) ?? 0, place: null })) : [];
  }))).flat();
  return more.length ? judge(books, [...holdings, ...more], false, strangers) : picture;
}

/** Null if nobody knows the coin, undefined if nobody answers. */
export async function readPicture(mint: string): Promise<Picture | null | undefined> {
  const had = kept.get(mint);
  if (had?.asking) return had.asking;
  if (had && Date.now() - had.at < FRESH_MS) return had.picture;
  const asking = draw(mint).catch(() => undefined);
  if (kept.size >= KEPT) kept.delete(kept.keys().next().value!);
  kept.set(mint, { at: had?.at ?? 0, picture: had?.picture ?? null, asking });
  const picture = await asking;
  const last = had?.picture && Date.now() - had.at < STANDS_MS ? had.picture : undefined;
  if (picture === undefined) {
    if (had && last) kept.set(mint, { ...had, asking: null });
    else kept.delete(mint);
    return last;
  }
  kept.set(mint, { at: Date.now(), picture, asking: null });
  return picture;
}

/** What a table says about a wallet that belongs to a group: the same name and the same colour as on the map. */
export type Mark = { id: string; name: string; colour: string; kind: "bundle" | "linked"; wallets: number; share: number };

/** The groups by their wallets, null while nobody knows them. */
export async function readGroups(mint: string): Promise<ReadonlyMap<string, Mark> | null> {
  const picture = await readPicture(mint);
  if (!picture) return null;
  return new Map(picture.groups.filter((one) => !isAlike(one)).flatMap(({ id, name, colour, proven, wallets, held }) => {
    const mark: Mark = { id, name, colour, kind: proven ? "bundle" : "linked", wallets: wallets.length, share: held };
    return wallets.map((wallet) => [wallet, mark] as const);
  }));
}
