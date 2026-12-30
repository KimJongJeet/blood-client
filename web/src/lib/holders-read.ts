import type { Picture } from "./forensics/judge.ts";
import { isGone } from "./forensics/words.ts";
import { type FunderKind, KNOWN_FUNDERS } from "./forensics-read.ts";
import { isAddress, list, number, record, text, whole } from "./market-read.ts";

// Who holds a coin, and what is known of each of them. How much it is comes from the state server alone: it adds up every account
// of the coin, exact at a slot that it names. What they paid, when they came and who sent them their first SOL comes from the
// engine, as far back as its books go. Whatever nobody has seen is null here, and never a zero that reads as "bought nothing".
// Nothing in here needs a browser or a server, so the tests can run it.

const MANY = 1e24;
const SIGNATURE = /^[1-9A-HJ-NP-Za-km-z]{64,90}$/;

/** What a holder is. A `vault` belongs to a program that is neither a market nor a lock. */
export type Kind = "wallet" | "vault" | "pool" | "lock" | "burn";

export const MARKS = ["dev", "sniper", "bundled", "linked", "fresh", "whale"] as const;
/** What a wallet stands out with. */
export type Mark = (typeof MARKS)[number];
/** From this percent of the supply on a wallet is a whale. */
export const WHALE = 1;

/** What a wallet has done with the coin. Sums are dollars and coins, times are milliseconds. */
export type Did = {
  buys: number | null;
  sells: number | null;
  bought: number | null;
  sold: number | null;
  paid: number | null;
  got: number | null;
  /** Not all of it was seen: every sum is at least this. */
  part: boolean;
  /** What the whole coin was worth at the average price of what it bought. */
  entry: number | null;
  /** What it has made with the coins that it sold. */
  realized: number | null;
  first: number | null;
  last: number | null;
  /** Its first trade. */
  tx: string | null;
  /** Coins that came without a trade. */
  received: number | null;
};

/** A step on the way of the money: who sent a wallet its first SOL. */
export type Step = {
  wallet: string;
  by: string;
  label: string | null;
  kind: FunderKind | null;
  sol: number | null;
  at: number | null;
  tx: string | null;
  /** How many wallets had their first SOL from there. */
  children: number | null;
};

/** Wallets that belong together, as the map draws them. */
export type Tied = { id: string; name: string; colour: string; kind: "bundle" | "linked" };

/** Somebody who holds the coin. `place` is his among them, 1 has the most, and null if nobody has counted that far. */
export type Row = { address: string; place: number | null; kind: "wallet" | "vault"; name: string | null; coins: number; sol: number | null; did: Did | null; from: Step | null; marks: Mark[]; tied: Tied | null };
/** What lies in a pool or in a lock, or was burned. */
export type Apart = { address: string; kind: "pool" | "lock" | "burn"; name: string; coins: number };

/** So many wallets and their share of the supply in percent. */
export type Part = { wallets: number; share: number };
export const PARTS = ["top10", "top50", "top100", "rest", "pools", "locked"] as const;
export type Spread = Record<(typeof PARTS)[number], Part>;

export type Head = {
  slot: number;
  /** Everybody was counted. If not, there are at least so many. */
  exact: boolean;
  supply: number;
  count: number | null;
  /** How many there were an hour and a day ago, and on the way here. */
  past: Past;
  spread: Spread;
  apart: Apart[];
  /** Who stands out, and what they hold together. What nobody has looked for is left out. */
  marks: Partial<Record<Mark, Part>>;
  /** The engine has seen the coin from its first trade on, and if not, since when. */
  whole: boolean;
  since: number | null;
  /** So many of the largest are put in order by anything else than their share. */
  among: number;
};
export type Past = { hour: number | null; day: number | null; points: [at: number, holders: number][] };
export const NO_PAST: Past = { hour: null, day: null, points: [] };

/** `next` is where the following rows begin, `total` how many there are of this kind. */
export type Page = Head & { rows: Row[]; total: number; next: number | null };

/** Coins that one wallet gave the other without a sale. */
export type Passed = { from: string; to: string; coins: number; at: number | null; tx: string | null };
/** What the open row of a wallet tells besides: how its first SOL came, three steps at most, and the coins that it got or gave
 *  away. */
export type About = { way: Step[]; passed: Passed[] };

/** The columns that a list can be put in order by. */
export const SORTS = ["share", "entry", "bought", "sold", "profit", "held", "traded", "from", "sol"] as const;
export type Sort = (typeof SORTS)[number];
export type View = { sort: Sort; up: boolean; only: Mark | null; find: string };
export const FIRST_VIEW: View = { sort: "share", up: false, only: null, find: "" };

// ---- What the state server says

/** An owner as the state server counts it. `rank` is its place among the holders, and pools and locks have none. */
export type Owner = { address: string; coins: number; rank: number | null; lamports: number | null; program: string | null; kind: Kind; name: string | null };
export type Held = { slot: number; exact: boolean; supply: number; count: number | null; owners: Owner[] };

const KINDS: Record<string, Kind> = { wallet: "wallet", program: "vault", pool: "pool", locked: "lock", burned: "burn" };
const raw = (v: unknown, decimals: number): number | null => (typeof v === "string" && /^\d{1,30}$/.test(v) ? Number(v) / 10 ** decimals : null);

/** `/state/holders/<mint>`: the owners of a coin, the largest first. Null if this is no such page. */
export function readHeld(answer: unknown): Held | null {
  const page = record(answer);
  const [slot, decimals] = [whole(page.slot), number(page.decimals, 0, 255)];
  if (slot === null || decimals === null || !Array.isArray(page.holders)) return null;
  const supply = raw(page.supply, decimals);
  if (!supply) return null;
  const owners = page.holders.flatMap((one): Owner[] => {
    const { owner, amount, rank, lamports, program, kind, name } = record(one);
    const coins = raw(amount, decimals);
    if (!isAddress(owner) || !coins) return [];
    return [{ address: owner, coins, rank: whole(rank) || null, lamports: number(lamports, 0, MANY), program: isAddress(program) ? program : null, kind: KINDS[String(kind)] ?? "vault", name: text(name, 40) || null }];
  });
  return { slot, exact: page.complete === true, supply, count: whole(page.holderCount), owners };
}

// ---- What the engine says

/** Seconds as milliseconds. */
const time = (v: unknown): number | null => {
  const at = number(v, 1, 1e11);
  return at === null ? null : at * 1000;
};

/** What the state server says lies a minute or two behind the chain. Of a coin that was younger than this by then, hardly
 *  anything is as it was. */
const YOUNG = 600_000;
const SLOT = 400;
/** So many holders fit on the engine's page. */
const FULL = 100;
const CODES: readonly Kind[] = ["wallet", "pool", "pool", "lock"];

/** The owners of a coin as they are now. Whoever has traded one of the last minutes is in the books of the engine alone, and those
 *  begin with its first trade: `answer` is its page about the holders, and `born` is when the coin was made. Of every other
 *  coin the count of the state server stands. */
export function caughtUp(held: Held | null, answer: unknown, born: number): Held | null {
  const page = record(answer);
  const [at, slot, supply] = [time(page.known) ?? time(page.at), whole(page.knownSlot), number(page.supply, 0, MANY)];
  if (page.whole !== 1 || !Array.isArray(page.wallets) || !at || !slot || !supply || !(born > 0)) return held;
  if (held?.owners.length && at - (slot - held.slot) * SLOT - born > YOUNG) return held;
  const had = new Map(held?.owners.map((one) => [one.address, one]));
  const owners = page.wallets.flatMap((row): Owner[] => {
    const [address, code, amount] = list(row);
    const coins = number(amount, 0, MANY);
    if (!isAddress(address) || !coins) return [];
    const one = had.get(address);
    return [{ address, coins, rank: null, lamports: one?.lamports ?? null, program: one?.program ?? null, kind: one && one.kind !== "wallet" ? one.kind : (CODES[whole(code) ?? 0] ?? "wallet"), name: one?.name ?? null }];
  });
  if (!owners.length) return held;
  owners.sort((a, b) => b.coins - a.coins);
  // Who is not on a page with room left has nothing any more. Next to a full one nobody else has more than its last.
  if (page.wallets.length < FULL) return { slot, exact: true, supply, count: owners.filter(({ kind }) => kind === "wallet" || kind === "vault").length, owners };
  const [seen, last] = [new Set(owners.map(({ address }) => address)), owners.at(-1)!.coins];
  return { slot, exact: false, supply, count: null, owners: [...owners, ...held?.owners.filter(({ address, coins }) => !seen.has(address) && coins <= last) ?? []] };
}

const signature = (v: unknown): string | null => (typeof v === "string" && SIGNATURE.test(v) ? v : null);

/** What the engine's books say of a wallet, and how many coins it has by them. */
export type Booked = Did & { holds: number | null };
/** What the engine knows of some wallets. */
export type Known = { did: Map<string, Booked>; from: Map<string, Step>; early: Set<string>; maker: string | null; price: number | null; whole: boolean; since: number | null };

export function readStep(row: unknown): Step | null {
  const one = record(row);
  if (!isAddress(one.wallet) || !isAddress(one.funder) || one.wallet === one.funder) return null;
  const known = KNOWN_FUNDERS.get(one.funder);
  return {
    wallet: one.wallet,
    by: one.funder,
    label: known?.label ?? null,
    kind: known?.kind ?? null,
    sol: number(one.sol, 0, MANY),
    at: time(one.at),
    tx: signature(one.signature),
    children: whole(one.children),
  };
}

/** The same out of the page about an address: who gave it its first SOL, and who gave it to him. */
export const readOldSteps = (answer: unknown): Step[] =>
  list(record(answer).fundingChain).flatMap((row) => {
    const [wallet, funder, sol, at] = list(row);
    return readStep({ wallet, funder, sol, at }) ?? [];
  });

const nothing = (page: Record<string, unknown>, maker: unknown): Known => ({ did: new Map(), from: new Map(), early: new Set(), maker: isAddress(maker) ? maker : null, price: number(page.price) || null, whole: page.whole === 1, since: time(page.since) });
const note = (known: Known, step: Step | null) => {
  if (step && !known.from.has(step.wallet)) known.from.set(step.wallet, step);
};

/** `/market/wallets/<mint>/<a>,<b>,…`: what these wallets have done with the coin and where their money came from. */
export function readWallets(answer: unknown): Known | null {
  const page = record(answer);
  if (!Array.isArray(page.wallets) || !Array.isArray(page.funders)) return null;
  const known = nothing(page, page.maker);
  for (const row of page.wallets) {
    const one = record(row);
    if (!isAddress(one.wallet)) continue;
    if (one.early === 1) known.early.add(one.wallet);
    known.did.set(one.wallet, {
      holds: number(one.held, 0, MANY),
      buys: whole(one.buys),
      sells: whole(one.sells),
      bought: number(one.bought, 0, MANY),
      sold: number(one.sold, 0, MANY),
      paid: number(one.paidUsd),
      got: number(one.gotUsd),
      part: one.part === 1,
      entry: number(one.entryCap) || null,
      realized: number(one.realizedUsd, -1e15),
      first: time(one.first),
      last: time(one.last),
      tx: signature(one.firstSignature),
      received: number(one.received, 0, MANY),
    });
  }
  for (const row of page.funders) note(known, readStep(row));
  return known;
}

/** The same out of the pages that the engine has had all along: the holders or the traders of a coin, and its forensics. They
 *  tell what a hundred wallets did, and not when. */
export function readOldPages(pages: { holders?: unknown; traders?: unknown; forensics?: unknown }): Known | null {
  const all = [pages.holders, pages.traders].map(record).filter((page) => Array.isArray(page.wallets) && page.held !== 1);
  const forensics = record(pages.forensics);
  if (!all.length && !Array.isArray(forensics.wallets)) return null;
  const known = nothing(all[0] ?? forensics, forensics.maker);
  for (const row of all.flatMap((page) => list(page.wallets))) {
    const [address, , coins, ...rest] = list(row);
    if (!isAddress(address) || known.did.has(address)) continue;
    const [paid, got, bought, sold] = rest.slice(0, 4).map((v) => number(v, 0, MANY));
    const [buys, sells] = [whole(rest[4]), whole(rest[5])];
    if (rest[6] === 1) known.maker ??= address;
    if (rest[6] === 2) known.early.add(address);
    // Of a coin that is older than the books a zero says nothing.
    if (!known.whole && !buys && !sells) continue;
    const holds = number(coins, 0, MANY);
    const received = known.whole && holds !== null ? Math.max(holds + (sold ?? 0) - (bought ?? 0), 0) : null;
    known.did.set(address, { holds, buys, sells, bought, sold, paid, got, part: !known.whole, entry: null, realized: null, first: null, last: null, tx: null, received });
  }
  for (const row of list(forensics.funders)) {
    const [wallet, funder, sol, at] = list(row);
    note(known, readStep({ wallet, funder, sol, at }));
  }
  return known;
}

const readPassed = (from: unknown, to: unknown, coins: unknown, at: unknown, tx: unknown): Passed[] =>
  isAddress(from) && isAddress(to) && from !== to ? [{ from, to, coins: number(coins, 0, MANY) ?? 0, at: time(at), tx: signature(tx) }] : [];
/** The coins that went from one wallet to another, out of the page about wallets or out of the one about forensics. */
export const readTransfers = (answer: unknown): Passed[] =>
  list(record(answer).transfers).flatMap((row) => {
    if (Array.isArray(row)) return readPassed(row[0], row[1], row[2], null, null);
    const one = record(row);
    return readPassed(one.from, one.to, one.coins, one.at, one.signature);
  });

/** `/market/marks/<mint>`: who was there first, and whose wallet was new. Null where nobody has looked. */
export function readMarks(answer: unknown): Record<"sniper" | "fresh", string[] | null> {
  const page = record(answer);
  const named = (v: unknown) => (Array.isArray(record(v).wallets) ? list(record(v).wallets).filter(isAddress) : null);
  return { sniper: named(page.early), fresh: named(page.fresh) };
}

/** `/market/line/<mint>`: how many holders there were an hour and a day ago, and in between. */
export function readLine(answer: unknown): Past {
  const page = record(answer);
  const points = list(page.points).flatMap((point): Past["points"] => {
    const [at, holders] = [time(list(point)[0]), whole(list(point)[1])];
    return at === null || holders === null ? [] : [[at, holders]];
  });
  return { hour: whole(page.hour), day: whole(page.day), points };
}

/** The largest holders by the map, which is there first: what they have, and who belongs together. All else is still on its way. */
export function fromMap({ bubbles, places, groups, maker, supply }: Pick<Picture, "bubbles" | "places" | "groups" | "maker" | "supply">): Row[] {
  const tied = new Map(groups.flatMap(({ id, name, colour, proven, wallets }) => wallets.map((wallet) => [wallet, { id, name, colour, kind: proven ? "bundle" : "linked" }] as [string, Tied])));
  const owners = [...bubbles.map(({ address, held }) => ({ address, name: null, held })), ...places.filter(({ kind }) => kind === "exchange" || kind === "program").map(({ address, name, share }) => ({ address, name, held: share }))];
  return owners
    .flatMap(({ held, ...one }) => (held && !isGone(held) ? [{ ...one, held }] : []))
    .sort((a, b) => b.held - a.held)
    .slice(0, 100)
    .map(({ address, name, held }, i): Row => {
      const group = tied.get(address) ?? null;
      const marks = MARKS.filter((mark) => (mark === "dev" ? address === maker : mark === "bundled" ? group?.kind === "bundle" : mark === "linked" ? group : mark === "whale" && held >= WHALE));
      return { address, place: i + 1, kind: "wallet", name, coins: (held / 100) * supply, sol: null, did: null, from: null, marks, tied: group };
    });
}

// ---- Both together

/** What somebody did, next to the coins that he has. If the books have another amount than the chain, they lack something, and
 *  their sums are the least it can be. Coins that came without a trade cost what nobody here knows, and as soon as he sells
 *  nobody can tell which ones went. */
export function matched({ holds, ...did }: Booked, coins: number, supply: number): Did {
  const { paid, got, bought, sold } = did;
  const received = did.received ?? 0;
  const agreed = holds !== null && Math.abs(holds - coins) <= 1e-6 * Math.max(coins, bought ?? 0, received);
  if (did.part || !agreed) return { ...did, part: true, entry: null, realized: null };
  if (!paid || !bought) return { ...did, entry: null, realized: null };
  const cost = paid / bought;
  return { ...did, entry: did.entry ?? cost * supply, realized: received > bought / 100 && sold ? null : (did.realized ?? (got ?? 0) - (sold ?? 0) * cost) };
}

export type Profit = { realized: number; open: number | null; all: number | null; percent: number | null };

/** In dollars what a wallet has made with the coins that it sold, and what those have gained by now that it bought and still
 *  has. Null if that is not known. */
export function profitOf({ did, coins }: Pick<Row, "coins" | "did">, price: number | null, supply: number): Profit | null {
  if (!did || did.entry === null || did.realized === null) return null;
  const [cost, sold] = [did.entry / supply, did.sold ?? 0];
  const own = Math.min(coins, Math.max((did.bought ?? 0) - sold, 0));
  const open = price === null ? null : own * (price - cost);
  const all = open === null ? null : did.realized + open;
  return { realized: did.realized, open, all, percent: all === null || !(sold + own) ? null : (all / ((sold + own) * cost)) * 100 };
}

/** How the supply is spread: over the holders from the largest down, and over what belongs to nobody. */
export function spreadOf(rows: Pick<Row, "coins">[], apart: Apart[], supply: number, count: number | null): Spread {
  const part = (some: { coins: number }[]): Part => ({ wallets: some.length, share: Math.min((some.reduce((all, { coins }) => all + coins, 0) / supply) * 100, 100) });
  const [pools, locked] = [part(apart.filter(({ kind }) => kind === "pool")), part(apart.filter(({ kind }) => kind !== "pool"))];
  const [top10, top50, top100] = [part(rows.slice(0, 10)), part(rows.slice(10, 50)), part(rows.slice(50, 100))];
  const named = [top10, top50, top100];
  const share = Math.max([...named, pools, locked].reduce((left, one) => left - one.share, 100), 0);
  return { top10, top50, top100, pools, locked, rest: { wallets: Math.max((count ?? rows.length) - named.reduce((all, { wallets }) => all + wallets, 0), 0), share } };
}

/** What nobody knows stands at the end, whichever way the rest goes. */
const inOrder = (up: boolean) => (a: number | null, b: number | null) => (a === null || b === null ? Number(a === null) - Number(b === null) : up ? a - b : b - a);

/** Puts rows, that come with the largest first, in another order. */
export function sorted(rows: Row[], { sort, up }: Pick<View, "sort" | "up">, price: number | null, supply: number): Row[] {
  if (sort === "share") return up ? [...rows].reverse() : rows;
  const order = inOrder(up);
  if (sort === "from") {
    // Wallets with the same money behind them stand together, the largest family first.
    const families = new Map<string, number>();
    for (const { from } of rows) if (from) families.set(from.by, (families.get(from.by) ?? 0) + 1);
    const size = ({ from }: Row) => (from ? families.get(from.by)! : null);
    return [...rows].sort((a, b) => order(size(a), size(b)) || (a.from && b.from ? a.from.by.localeCompare(b.from.by) : 0));
  }
  const value: Record<Exclude<Sort, "share" | "from">, (row: Row) => number | null> = {
    entry: ({ did }) => did?.entry ?? null,
    bought: ({ did }) => did?.paid ?? null,
    sold: ({ did }) => did?.got ?? null,
    profit: (row) => profitOf(row, price, supply)?.all ?? null,
    // Whoever has held it longest came first.
    held: ({ did }) => (did?.first && !did.part ? -did.first : null),
    traded: ({ did }) => did?.last ?? null,
    sol: ({ sol }) => sol,
  };
  return rows.map((row) => ({ row, n: value[sort](row) })).sort((a, b) => order(a.n, b.n)).map(({ row }) => row);
}

/** The rows that somebody looks for: by any part of the address, or by name. Upper and lower case count if that finds one. */
export function found<T extends { address: string; name: string | null }>(rows: T[], find: string): T[] {
  const wanted = find.trim();
  if (!wanted) return rows;
  const loose = wanted.toLowerCase();
  const hits = rows.filter(({ address, name }) => address.toLowerCase().includes(loose) || name?.toLowerCase().includes(loose));
  const sharp = hits.filter(({ address }) => address.includes(wanted));
  return sharp.length ? sharp : hits;
}
