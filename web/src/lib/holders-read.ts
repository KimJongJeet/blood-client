import type { Picture } from "./forensics/judge.ts";
import { MAYHEM_AGENT } from "./forensics/known.ts";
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
  /** What it has made in all by the engine's own reckoning, where nobody says how many coins it bought. */
  gain?: { usd: number; percent: number } | null;
  first: number | null;
  last: number | null;
  /** Its first trade, and the slot that it was in. */
  tx: string | null;
  slot: number | null;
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

/** Somebody who holds the coin, or did. `place` is his in the list, 1 has the most, and null if nobody has counted that far. `late`
 *  is how many slots after the coin's first one he came. */
export type Row = { address: string; place: number | null; kind: "wallet" | "vault"; name: string | null; coins: number; sol: number | null; did: Did | null; from: Step | null; late: number | null; marks: Mark[]; tied: Tied | null };
/** What lies in a pool or in a lock, was burned, or belongs to pump.fun's agent, which trades along in a Mayhem coin. */
export type Apart = { address: string; kind: "pool" | "lock" | "burn" | "agent"; name: string; coins: number };

/** So many wallets and their share of the supply in percent. */
export type Part = { wallets: number; share: number };
export const PARTS = ["top10", "top50", "top100", "rest", "pools", "agent", "locked"] as const;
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
/** One of them alone, and what its figures are measured by. */
export type One = Pick<Head, "supply" | "whole" | "since"> & { row: Row | null };

/** Coins that one wallet gave the other without a sale. */
export type Passed = { from: string; to: string; coins: number; at: number | null; tx: string | null };
/** What the open row of a wallet tells besides: how its first SOL came, three steps at most, and the coins that it got or gave
 *  away. */
export type About = { way: Step[]; passed: Passed[] };

/** Whom a list is about: those who hold the coin, the hundred who made the most with it, or those who came first. */
export const WHOM = ["holders", "traders", "early"] as const;
export type Whom = (typeof WHOM)[number];
/** The columns that a list can be put in order by. */
export const SORTS = ["share", "entry", "bought", "sold", "profit", "held", "traded", "from", "sol", "came"] as const;
export type Sort = (typeof SORTS)[number];
export type View = { who: Whom; sort: Sort; up: boolean; only: Mark | null; find: string };
const first = (who: Whom, sort: Sort): View => ({ who, sort, up: false, only: null, find: "" });
/** How each of them begins. */
export const FIRST_VIEW: Record<Whom, View> = { holders: first("holders", "share"), traders: first("traders", "profit"), early: first("early", "came") };

// ---- What the state server says

/** An owner as the state server counts it. `rank` is its place among the holders, and pools and locks have none. `slot` is where it was
 *  counted, if not with the others, and `accounts` in how many they lie, if that is more than one. */
export type Owner = { address: string; coins: number; rank: number | null; lamports: number | null; program: string | null; kind: Kind; name: string | null; slot?: number; accounts?: number };
/** `at` is when the slot was, if somebody can tell. */
export type Held = { slot: number; at: number | null; exact: boolean; supply: number; count: number | null; owners: Owner[] };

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
    const { owner, amount, rank, lamports, program, kind, name, accounts } = record(one);
    const coins = raw(amount, decimals);
    if (!isAddress(owner) || !coins) return [];
    return [{ address: owner, coins, rank: whole(rank) || null, lamports: number(lamports, 0, MANY), program: isAddress(program) ? program : null, kind: KINDS[String(kind)] ?? "vault", name: text(name, 40) || null, ...((whole(accounts) ?? 0) > 1 ? { accounts: whole(accounts)! } : {}) }];
  });
  return { slot, at: null, exact: page.complete === true, supply, count: whole(page.holderCount), owners };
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
/** So many milliseconds a slot takes: measured on December 30 over 39,000 of them, and the same over two days. */
export const SLOT = 216.3;
/** So many holders fit on the engine's page. */
const FULL = 100;
const CODES: readonly Kind[] = ["wallet", "pool", "pool", "lock"];

/** Until when a page of the engine goes. */
export function untilOf(answer: unknown): number | null {
  const page = record(answer);
  return time(page.known) ?? time(page.at);
}
/** When a slot was, by a page of the engine: it says which one it had reached by when, and that of every first SOL. The nearest one counts. */
export function timeOf(slot: number, answer: unknown): number | null {
  const page = record(answer);
  const known = [[untilOf(page), whole(page.knownSlot)], ...list(page.funders).map((row) => [time(list(row)[3]), whole(list(row)[4])])];
  const far = ([, one]: (number | null)[]) => Math.abs(one! - slot);
  const near = known.filter(([at, one]) => at && one).reduce<(number | null)[] | null>((best, one) => (best && far(best) <= far(one) ? best : one), null);
  return near && near[0]! - (near[1]! - slot) * SLOT;
}
/** When somebody was counted. */
export const countedAt = (held: Pick<Held, "at" | "slot">, slot = held.slot): number | null => (held.at === null ? null : held.at + (slot - held.slot) * SLOT);

/** The owners of a coin as they are now. Whoever has traded one of the last minutes is in the books of the engine alone, and those
 *  begin with its first trade: `answer` is its page about the holders, and `born` is when the coin was made. Of every other
 *  coin the count of the state server stands. */
export function caughtUp(held: Held | null, answer: unknown, born: number): Held | null {
  const page = record(answer);
  const [slot, supply] = [whole(page.knownSlot), number(page.supply, 0, MANY)];
  const at = timeOf(slot ?? 0, page);
  if (page.whole !== 1 || !Array.isArray(page.wallets) || !at || !slot || !supply || !(born > 0)) return held;
  if (held?.owners.length && timeOf(held.slot, page)! - born > YOUNG) return held;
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
  if (page.wallets.length < FULL) return { slot, at, exact: true, supply, count: owners.filter(({ kind }) => kind === "wallet" || kind === "vault").length, owners };
  const [seen, last] = [new Set(owners.map(({ address }) => address)), owners.at(-1)!.coins];
  return { slot, at, exact: false, supply, count: null, owners: [...owners, ...held?.owners.filter(({ address, coins }) => !seen.has(address) && coins <= last) ?? []] };
}

const signature = (v: unknown): string | null => (typeof v === "string" && SIGNATURE.test(v) ? v : null);

/** What the engine's books say of a wallet, and how many coins it has by them. */
export type Booked = Did & { holds: number | null };
/** What the engine knows of some wallets, and until when. `came` is how many slots after the coin's first one somebody did, `early` are those
 *  who were quicker than anybody can be who had to see it first, and `when` tells when a slot was. */
export type Known = { did: Map<string, Booked>; from: Map<string, Step>; came: Map<string, number>; early: Set<string>; maker: string | null; price: number | null; whole: boolean; since: number | null; at: number | null; when: (slot: number | null) => number | null };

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

const nothing = (page: Record<string, unknown>, maker: unknown): Known => ({ did: new Map(), from: new Map(), came: new Map(), early: new Set(), maker: isAddress(maker) ? maker : null, price: number(page.price) || null, whole: page.whole === 1, since: time(page.since), at: untilOf(page), when: (slot) => slot && timeOf(slot, page) });
const note = (known: Known, step: Step | null) => {
  if (step && !known.from.has(step.wallet)) known.from.set(step.wallet, step);
};
const arrive = (known: Known, page: Record<string, unknown>, wallet: string, slot: number | null) => {
  const born = whole(page.birthSlot);
  if (born && slot) known.came.set(wallet, Math.max(slot - born, 0));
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
    arrive(known, page, one.wallet, whole(one.firstSlot));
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
      slot: whole(one.firstSlot) || null,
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
  const known = { ...nothing(all[0] ?? forensics, forensics.maker), when: nothing(forensics, null).when };
  const slots = new Map(list(forensics.wallets).map((row) => [String(list(row)[0]), whole(list(row)[2]) || null]));
  for (const [wallet, slot] of slots) if (isAddress(wallet)) arrive(known, forensics, wallet, slot);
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
    const slot = slots.get(address) ?? null;
    known.did.set(address, { holds, buys, sells, bought, sold, paid, got, part: !known.whole, entry: null, realized: null, first: known.when(slot), last: null, tx: null, slot, received });
  }
  for (const row of list(forensics.funders)) {
    const [wallet, funder, sol, at] = list(row);
    note(known, readStep({ wallet, funder, sol, at }));
  }
  return known;
}

/** A trade of a wallet, as the tape has it. */
export type Traded = { tx: string; at: number; buy: boolean; usd: number; coins: number };
/** `/market/trader/<mint>/<wallet>`: the last trades of a wallet, the newest first. */
export const readTape = (answer: unknown): Traded[] =>
  list(record(answer).trades).flatMap((row): Traded[] => {
    const [, tx, at, buy, usd, , coins] = list(row);
    return time(at) ? [{ tx: String(tx), at: time(at)!, buy: buy === 1, usd: number(usd) ?? 0, coins: number(coins, 0, MANY) ?? 0 }] : [];
  });

/** The books of somebody who has made these trades and no others. */
function booked(trades: readonly Traded[]): Booked {
  const [buys, sells] = [trades.filter(({ buy }) => buy), trades.filter(({ buy }) => !buy)];
  const sum = (some: readonly Traded[], of: "usd" | "coins") => some.reduce((all, one) => all + one[of], 0);
  const [bought, sold, oldest] = [sum(buys, "coins"), sum(sells, "coins"), trades[trades.length - 1]];
  return { holds: bought - sold, buys: buys.length, sells: sells.length, bought, sold, paid: sum(buys, "usd"), got: sum(sells, "usd"), part: false, entry: null, realized: null, first: oldest.at, last: trades[0].at, tx: oldest.tx, slot: null, received: 0 };
}

/** What the page about an address says of its trades of one coin: how many there were, and the dollars. It does not say how many coins it
 *  bought. Null if it has another hundred that are worth more. */
export function readPosition(answer: unknown, mint: string, { whole: known, when }: Pick<Known, "whole" | "when">): Booked | null {
  const row = list(record(answer).positions).map(list).find(([one]) => one === mint);
  if (!row) return null;
  const [holds, worth, paid, got] = row.slice(3, 7).map((v) => number(v, 0, MANY));
  const [made, buys, sells, slot, received] = [number(row[7], -1e15), whole(row[8]), whole(row[9]), whole(row[11]) || null, number(row[12], 0, MANY)];
  if (!known && !buys && !sells) return null;
  const [back, cost] = [(got ?? 0) + (worth ?? 0), (got ?? 0) + (worth ?? 0) - (made ?? 0)];
  // Coins that it did not buy cost nobody knows what. The engine takes them out, and then it has made less than came back.
  const all = made !== null && buys && (worth || !holds) && cost > 0 && made >= back - (paid ?? 0) - 1e-5 * Math.max(back, paid ?? 0);
  return { holds, buys, sells, bought: null, sold: null, paid, got, part: !known, entry: null, realized: null, gain: all ? { usd: made, percent: (made / cost) * 100 } : null, first: when(slot), last: null, tx: null, slot, received: known ? received : null };
}

/** What one wallet did, out of three pages that tell a part of it each: `row` is its own among the hundred, `sum` is what the page about its
 *  address says, and `tape` are its last trades. Where all that it ever made are among them, they tell the most. */
export function allOf(row: Booked | undefined, sum: Booked | null, tape: readonly Traded[]): Booked | undefined {
  const kept = tape.length ? booked(tape) : null;
  if (!sum) return row ? { ...row, last: kept?.last ?? row.last } : kept ? { ...kept, part: true } : undefined;
  const full = [kept, row].find((one) => one && one.buys === sum.buys && one.sells === sum.sells);
  const { bought, sold, paid, got, first, tx } = full ?? sum;
  // The engine counts as received what came before the first trade.
  const received = sum.received === null || bought === null ? sum.received : Math.max((sum.holds ?? 0) + (sold ?? 0) - bought, sum.received);
  return { ...sum, bought, sold, paid, got, received, first: Math.min(first ?? Infinity, sum.first ?? Infinity) || null, tx, last: kept?.last ?? row?.last ?? null };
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
  const owners = [...bubbles.map(({ address, held }) => ({ address, name: null, held })), ...places.filter(({ address, kind }) => (kind === "exchange" || kind === "program") && address !== MAYHEM_AGENT).map(({ address, name, share }) => ({ address, name, held: share }))];
  return owners
    .flatMap(({ held, ...one }) => (held && !isGone(held) ? [{ ...one, held }] : []))
    .sort((a, b) => b.held - a.held)
    .slice(0, 100)
    .map(({ address, name, held }, i): Row => {
      const group = tied.get(address) ?? null;
      const marks = MARKS.filter((mark) => (mark === "dev" ? address === maker : mark === "bundled" ? group?.kind === "bundle" : mark === "linked" ? group : mark === "whale" && held >= WHALE));
      return { address, place: i + 1, kind: "wallet", name, coins: (held / 100) * supply, sol: null, did: null, from: null, late: null, marks, tied: group };
    });
}

// ---- Both together

/** The same amount, but for what is lost when a number is written down. */
const same = (a: number, b: number, of = 0) => Math.abs(a - b) <= 1e-6 * Math.max(a, b, of);
/** The books and an account may be read some seconds apart. */
const ABOUT = 10_000;

/** What somebody did, next to the coins that he had `at` a time. If the books have another amount than the chain, they lack something, and
 *  their sums are the least it can be. Coins that came without a trade cost what nobody here knows, and as soon as he sells
 *  nobody can tell which ones went. */
export function matched({ holds, ...did }: Booked, coins: number, supply: number, at: number | null = null): Did {
  const { paid, got, bought, sold } = did;
  const received = did.received ?? 0;
  const lacking: Did = { ...did, part: true, entry: null, realized: null, gain: null };
  const agreed = holds !== null && same(holds, coins, Math.max(bought ?? 0, received));
  // Whoever has traded since he was counted has something else by now, and that says nothing against the books.
  const since = !agreed && at !== null && did.last !== null && did.last > at - ABOUT;
  if (!agreed && !since) return lacking;
  if (since) did.gain = null;
  if (bought === null) return did;
  // Of an older coin he may have had some before the books begin. If all that he has and has sold was bought since, he had none.
  if (did.part && (since || coins + (sold ?? 0) > bought * (1 + 1e-5))) return lacking;
  if (!paid || !bought) return { ...did, entry: null, realized: null };
  const cost = paid / bought;
  return { ...did, entry: did.entry ?? cost * supply, realized: since || (received > bought / 100 && sold) ? null : (did.realized ?? (got ?? 0) - (sold ?? 0) * cost) };
}

/** Whether somebody who has nothing left has sold it. He may have sent it to somebody else. */
export const soldAll = ({ coins, did }: Pick<Row, "coins" | "did">): boolean => coins < 1e-6 && !!did?.sells && did.sold !== null && did.bought !== null && did.sold >= 0.99 * (did.bought + (did.received ?? 0));

/** `realized` and `open` are null where only the sum of the two is known. */
export type Profit = { realized: number | null; open: number | null; all: number | null; percent: number | null };

/** In dollars what a wallet has made with the coins that it sold, and what those have gained by now that it bought and still
 *  has. Null if that is not known. */
export function profitOf({ did, coins }: Pick<Row, "coins" | "did">, price: number | null, supply: number): Profit | null {
  if (!did) return null;
  if (did.entry === null || did.realized === null) return did.gain ? { realized: null, open: null, all: did.gain.usd, percent: did.gain.percent } : null;
  const [cost, sold] = [did.entry / supply, did.sold ?? 0];
  const own = Math.min(coins, Math.max((did.bought ?? 0) - sold, 0));
  const open = !own ? 0 : price === null ? null : own * (price - cost);
  const all = open === null ? null : did.realized + open;
  return { realized: did.realized, open, all, percent: all === null || !(sold + own) ? null : (all / ((sold + own) * cost)) * 100 };
}

/** How the supply is spread: over the holders from the largest down, and over what belongs to nobody. */
export function spreadOf(rows: Pick<Row, "coins">[], apart: Apart[], supply: number, count: number | null): Spread {
  const part = (some: { coins: number }[]): Part => ({ wallets: some.length, share: Math.min((some.reduce((all, { coins }) => all + coins, 0) / supply) * 100, 100) });
  const [pools, agent, locked] = [["pool"], ["agent"], ["lock", "burn"]].map((kinds) => part(apart.filter(({ kind }) => kinds.includes(kind))));
  const [top10, top50, top100] = [part(rows.slice(0, 10)), part(rows.slice(10, 50)), part(rows.slice(50, 100))];
  const named = [top10, top50, top100];
  const share = Math.max([...named, pools, agent, locked].reduce((left, one) => left - one.share, 100), 0);
  return { top10, top50, top100, pools, agent, locked, rest: { wallets: Math.max((count ?? rows.length) - named.reduce((all, { wallets }) => all + wallets, 0), 0), share } };
}

/** What nobody knows stands at the end, whichever way the rest goes. */
const inOrder = (up: boolean) => (a: number | null, b: number | null) => (a === null || b === null ? Number(a === null) - Number(b === null) : up ? a - b : b - a);

/** Puts rows in another order. Those that are alike in it stay as they were. */
/** Within so many slots of the coin's first one somebody is a sniper, by the engine as well as by the map. */
const AT_ONCE = 4;
export function sorted(rows: Row[], { sort, up }: Pick<View, "sort" | "up">, price: number | null, supply: number): Row[] {
  const order = inOrder(up);
  if (sort === "from") {
    // Wallets with the same money behind them stand together, the largest family first.
    const families = new Map<string, number>();
    for (const { from } of rows) if (from) families.set(from.by, (families.get(from.by) ?? 0) + 1);
    const size = ({ from }: Row) => (from ? families.get(from.by)! : null);
    return [...rows].sort((a, b) => order(size(a), size(b)) || (a.from && b.from ? a.from.by.localeCompare(b.from.by) : 0));
  }
  const value: Record<Exclude<Sort, "from">, (row: Row) => number | null> = {
    share: ({ coins }) => coins,
    entry: ({ did }) => did?.entry ?? null,
    bought: ({ did }) => did?.paid ?? null,
    sold: ({ did }) => did?.got ?? null,
    profit: (row) => profitOf(row, price, supply)?.all ?? null,
    // Whoever has held it longest came first.
    held: ({ did }) => (did?.first && !did.part ? -did.first : null),
    traded: ({ did }) => did?.last ?? null,
    sol: ({ sol }) => sol,
    came: ({ late, marks }) => (late !== null ? -late : marks.includes("sniper") ? -AT_ONCE : null),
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
