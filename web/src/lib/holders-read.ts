import { isAlike, type Picture } from "./forensics/judge.ts";
import { MAYHEM_AGENT } from "./forensics/known.ts";
import { isGone } from "./forensics/words.ts";
import { type FunderKind, KNOWN_FUNDERS } from "./forensics-read.ts";
import type { Market } from "./market.ts";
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
  /** The coins that it has by the books, if it has traded since it was counted. */
  left?: number;
  first: number | null;
  last: number | null;
  /** Its first trade, and the slot that it was in. */
  tx: string | null;
  slot: number | null;
  /** Coins that came without a trade. */
  received: number | null;
  /** Coins that it burned itself, if it did and somebody saw it. */
  burned?: number;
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

/** How long after the coin's first trade somebody came: in slots, in milliseconds, and as which of the buyers. */
export type Came = { slots: number | null; ms: number | null; turn: number | null };

/** Somebody who holds the coin, or did. `place` is his in the list, 1 has the most, and null if nobody has counted that far. A `vault` is no
 *  person but an exchange or the address of a program: it has no place, and what goes through it are the trades of others. */
export type Row = { address: string; place: number | null; kind: "wallet" | "vault"; name: string | null; coins: number; sol: number | null; did: Did | null; from: Step | null; came: Came | null; marks: Mark[]; tied: Tied | null };
/** What lies in a pool or in a lock, was burned, belongs to pump.fun's agent, which trades along in a Mayhem coin, or is kept for others by
 *  an exchange or a program. */
export type Apart = { address: string; kind: "pool" | "lock" | "burn" | "agent" | "exchange" | "program"; name: string; coins: number; lock?: Lock };
/** What a lock says about itself: when its first coins come free and when the last ones do, and whether somebody may end it before.
 *  `until` may have passed, and nobody has taken them out yet. What nobody can read there is null. */
export type Lock = { from: number | null; until: number; cancelable: boolean | null };

/** So many wallets and their share of the supply in percent. */
export type Part = { wallets: number; share: number };
export const PARTS = ["top10", "top50", "top100", "rest", "exchanges", "programs", "pools", "agent", "locked"] as const;
/** What belongs to no person, by the part of the whole that it is. */
export const APART = { exchanges: ["exchange"], programs: ["program"], pools: ["pool"], agent: ["agent"], locked: ["lock", "burn"] } as const satisfies Partial<Record<(typeof PARTS)[number], readonly Apart["kind"][]>>;
export type Spread = Record<(typeof PARTS)[number], Part>;

export type Head = {
  slot: number;
  /** Everybody was counted. If not, there are at least so many. */
  exact: boolean;
  supply: number;
  count: number | null;
  /** How many the engine had at that time. It sees whoever comes and goes at once, but it has not counted everybody. */
  books: number | null;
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
/** How many more there are than an hour and a day ago. */
export type Past = { hour: number | null; day: number | null };
export const NO_PAST: Past = { hour: null, day: null };

/** `next` is where the following rows begin, `total` how many there are of this kind. */
export type Page = Head & { rows: Row[]; total: number; next: number | null };
/** One of them alone, when its coins were counted, and what its figures are measured by. */
export type One = Pick<Head, "slot" | "supply" | "whole" | "since"> & { row: Row | null };

/** Coins that one wallet gave the other without a sale. */
export type Passed = { from: string; to: string; coins: number; at: number | null; tx: string | null };
/** The transaction in which a wallet burned coins for the first time. */
export type Burn = { wallet: string; at: number | null; tx: string | null };
/** What the open row of a wallet tells besides: how its first SOL came, three steps at most, the coins that it got or gave
 *  away, and where to see that it burned some. */
export type About = { way: Step[]; passed: Passed[]; burn?: Burn | null };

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
 *  counted, if not with the others. */
export type Owner = { address: string; coins: number; rank: number | null; lamports: number | null; program: string | null; kind: Kind; name: string | null; slot?: number; lock?: Lock };
/** `at` is when the slot was, and `pace` how many milliseconds one takes, if somebody can tell. */
export type Held = { slot: number; at: number | null; pace: number | null; exact: boolean; supply: number; count: number | null; owners: Owner[] };

const KINDS: Record<string, Kind> = { wallet: "wallet", program: "vault", pool: "pool", locked: "lock", burned: "burn" };
const raw = (v: unknown, decimals: number): number | null => (typeof v === "string" && /^\d{1,30}$/.test(v) ? Number(v) / 10 ** decimals : null);
/** Seconds as milliseconds. */
const time = (v: unknown): number | null => {
  const at = number(v, 1, 1e11);
  return at === null ? null : at * 1000;
};
/** Until when it holds. Not every lock tells. */
function readLock(owner: unknown): { lock?: Lock } {
  const { from, until, cancelable } = record(owner);
  const end = time(until);
  return end === null ? {} : { lock: { from: time(from), until: end, cancelable: typeof cancelable === "boolean" ? cancelable : null } };
}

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
    return [{ address: owner, coins, rank: whole(rank) || null, lamports: number(lamports, 0, MANY), program: isAddress(program) ? program : null, kind: KINDS[String(kind)] ?? "vault", name: text(name, 40) || null, ...readLock(one) }];
  });
  return { slot, at: null, pace: null, exact: page.complete === true, supply, count: whole(page.holderCount), owners };
}

// ---- What the engine says

/** What the state server says lies a minute or two behind the chain. Of a coin that was younger than this by then, hardly
 *  anything is as it was. */
const YOUNG = 600_000;
/** When a slot was is only reckoned, so whatever was this long before it was before it for sure. */
const SURE = 5_000;
/** So many holders fit on the engine's page. */
const FULL = 100;
const CODES: readonly Kind[] = ["wallet", "pool", "pool", "lock"];

/** Until when a page of the engine goes. */
export function untilOf(answer: unknown): number | null {
  const page = record(answer);
  return time(page.known) ?? time(page.at);
}
/** How long it took from one slot to another. */
const stretch = (from: number, to: number, pace: number | null): number | null => (from === to ? 0 : pace && (to - from) * pace);
/** When a slot was, by a page of the engine: it says which one it had reached by when, and that of every first SOL. It is reckoned from the
 *  nearest one, with so many milliseconds to a slot. */
export function timeOf(slot: number, answer: unknown, pace: number | null): number | null {
  const page = record(answer);
  const known = [[untilOf(page), whole(page.knownSlot)], ...list(page.funders).map((row) => [time(list(row)[3]), whole(list(row)[4])])];
  const far = ([, one]: (number | null)[]) => Math.abs(one! - slot);
  const near = known.filter(([at, one]) => at && one).reduce<(number | null)[] | null>((best, one) => (best && far(best) <= far(one) ? best : one), null);
  const since = near && stretch(near[1]!, slot, pace);
  return since === null ? null : near![0]! + since;
}
/** When somebody was counted. */
export function countedAt(held: Pick<Held, "at" | "slot" | "pace">, slot = held.slot): number | null {
  const since = stretch(held.slot, slot, held.pace);
  return held.at === null || since === null ? null : held.at + since;
}

/** The owners of a coin as they are now. Whoever has traded one of the last minutes is in the books of the engine alone, and those
 *  begin with its first trade: `answer` is its page about the holders, `born` is when the coin was made, and `traded` when
 *  somebody traded it last. Of every other coin the count of the state server stands, even if there is none right now. */
export function caughtUp(held: Held | null, answer: unknown, born: number, pace: number | null, traded = Infinity): Held | null {
  const page = record(answer);
  const [slot, supply] = [whole(page.knownSlot), number(page.supply, 0, MANY)];
  const at = timeOf(slot ?? 0, page, pace);
  if (page.whole !== 1 || !Array.isArray(page.wallets) || !at || !slot || !supply || !(born > 0)) return held;
  const counted = held && timeOf(held.slot, page, pace);
  if ((counted ?? at) - born > YOUNG || (held?.owners.length && counted && traded < counted - SURE)) return held;
  const had = new Map(held?.owners.map((one) => [one.address, one]));
  const owners = page.wallets.flatMap((row): Owner[] => {
    const [address, code, amount] = list(row);
    const coins = number(amount, 0, MANY);
    if (!isAddress(address) || !coins) return [];
    const one = had.get(address);
    return [{ address, coins, rank: null, lamports: one?.lamports ?? null, program: one?.program ?? null, kind: one && one.kind !== "wallet" ? one.kind : (CODES[whole(code) ?? 0] ?? "wallet"), name: one?.name ?? null }];
  });
  // What they have together cannot be more than there is. Then the books have missed how some of it went.
  if (!owners.length || owners.reduce((sum, { coins }) => sum + coins, 0) > supply * 1.001) return held;
  owners.sort((a, b) => b.coins - a.coins);
  // Who is not on a page with room left has nothing any more. Next to a full one nobody else has more than its last.
  if (page.wallets.length < FULL) return { slot, at, pace, exact: true, supply, count: owners.filter(({ kind }) => kind === "wallet" || kind === "vault").length, owners };
  const [seen, last] = [new Set(owners.map(({ address }) => address)), owners.at(-1)!.coins];
  return { slot, at, pace, exact: false, supply, count: null, owners: [...owners, ...held?.owners.filter(({ address, coins }) => !seen.has(address) && coins <= last) ?? []] };
}

/** Of a coin that trades against another one the engine may not know the dollars. Then it has a zero there, although coins were traded. */
const priced = (usd: number | null, traded: number | null): number | null => (usd === 0 && traded ? null : usd);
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

const nothing = (page: Record<string, unknown>, maker: unknown, pace: number | null = null): Known => ({ did: new Map(), from: new Map(), came: new Map(), early: new Set(), maker: isAddress(maker) ? maker : null, price: number(page.price) || null, whole: page.whole === 1, since: time(page.since), at: untilOf(page), when: (slot) => slot && timeOf(slot, page, pace) });
const note = (known: Known, step: Step | null) => {
  if (step && !known.from.has(step.wallet)) known.from.set(step.wallet, step);
};
const arrive = (known: Known, page: Record<string, unknown>, wallet: string, slot: number | null) => {
  const born = whole(page.birthSlot) || whole(record(page.launch).slot);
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
    const [has, bought, sold, received, gave, burned] = [one.held, one.bought, one.sold, one.received, one.gave, one.burned].map((v) => number(v, 0, MANY));
    const [part, gone] = [one.part === 1, (sold ?? 0) + (gave ?? 0) + (burned ?? 0)];
    known.did.set(one.wallet, {
      // Where a trade may have escaped, this is what it would have if none had. The chain says whether that is so.
      holds: !part ? has : bought === null ? null : bought + (received ?? 0) - gone,
      buys: whole(one.buys),
      sells: whole(one.sells),
      bought,
      sold,
      paid: number(one.paidUsd),
      got: number(one.gotUsd),
      part,
      entry: number(one.entryCap) || null,
      realized: number(one.realizedUsd, -1e15),
      first: time(one.first),
      last: time(one.last),
      tx: signature(one.firstSignature),
      slot: whole(one.firstSlot) || null,
      // More went out than anybody saw coming in, so the rest came unseen.
      received: received === null || part || has === null || bought === null ? received : Math.max(received, has + gone - bought),
      ...(burned ? { burned } : {}),
    });
  }
  for (const row of page.funders) note(known, readStep(row));
  return known;
}

/** The same out of the pages that the engine has had all along: the holders or the traders of a coin, and its forensics. They
 *  tell what a hundred wallets did, and of when it was only the slot. */
export function readOldPages(pages: { holders?: unknown; traders?: unknown; forensics?: unknown }, pace: number | null): Known | null {
  const all = [pages.holders, pages.traders].map(record).filter((page) => Array.isArray(page.wallets) && page.held !== 1);
  const forensics = record(pages.forensics);
  if (!all.length && !Array.isArray(forensics.wallets)) return null;
  const known = { ...nothing(all[0] ?? forensics, forensics.maker), when: nothing(forensics, null, pace).when };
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
    known.did.set(address, { holds, buys, sells, bought, sold, paid: priced(paid, buys), got: priced(got, sells), part: !known.whole, entry: null, realized: null, first: known.when(slot), last: null, tx: null, slot, received });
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

/** `/market/trades/<mint>/<upto>`, the first pages of the tape: who bought first, as which one and how long after the coin's first trade, and
 *  what they did on these pages. Nobody if that trade is not on them. The engine counts from the first one that it has seen, which is the
 *  coin's own only where it has followed the coin from there on. */
export function readFirst(pages: readonly unknown[]): { came: Map<string, Came>; did: Map<string, Booked> } {
  const rows = pages.map(record).flatMap(({ whole, trades }) => (whole === 1 ? list(trades).map(list) : [])).sort(([a], [b]) => Number(a) - Number(b));
  const born = rows[0]?.[0] === 0 ? time(rows[0][2]) : null;
  const [came, theirs] = [new Map<string, Came>(), new Map<string, unknown[]>()];
  if (born !== null) {
    for (const row of rows) {
      const [, , at, buy, , , , , wallet] = row;
      if (!isAddress(wallet)) continue;
      if (buy === 1 && !came.has(wallet)) came.set(wallet, { slots: null, ms: Math.max((time(at) ?? born) - born, 0), turn: came.size + 1 });
      theirs.set(wallet, [row, ...(theirs.get(wallet) ?? [])]);
    }
  }
  // They may have gone on after that.
  const did = [...came.keys()].flatMap((wallet): [string, Booked][] => {
    const trades = readTape({ trades: theirs.get(wallet) });
    return trades.length ? [[wallet, { ...booked(trades), part: true }]] : [];
  });
  return { came, did: new Map(did) };
}

/** The tape knows the order in which they came, and only of some of them somebody has written down the slot. But whoever was quicker than
 *  one of the first block was in it as well. */
export function inFirstBlock(tape: ReadonlyMap<string, Came>, isIn: (address: string) => boolean): Map<string, Came> {
  const last = Math.max(0, ...[...tape].flatMap(([address, { ms, turn }]) => (isIn(address) && ms! <= 1_000 ? [turn!] : [])));
  return new Map([...tape].map(([address, came]) => [address, came.turn! <= last ? { ...came, slots: 0 } : came]));
}

/** The books of somebody who has made these trades and no others. */
function booked(trades: readonly Traded[]): Booked {
  const [buys, sells] = [trades.filter(({ buy }) => buy), trades.filter(({ buy }) => !buy)];
  const sum = (some: readonly Traded[], of: "usd" | "coins") => some.reduce((all, one) => all + one[of], 0);
  const [bought, sold, oldest] = [sum(buys, "coins"), sum(sells, "coins"), trades[trades.length - 1]];
  return { holds: bought - sold, buys: buys.length, sells: sells.length, bought, sold, paid: priced(sum(buys, "usd"), buys.length), got: priced(sum(sells, "usd"), sells.length), part: false, entry: null, realized: null, first: oldest.at, last: trades[0].at, tx: oldest.tx, slot: null, received: 0 };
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
  return { holds, buys, sells, bought: null, sold: null, paid: priced(paid, buys), got: priced(got, sells), part: !known, entry: null, realized: null, gain: all ? { usd: made, percent: (made / cost) * 100 } : null, first: when(slot), last: null, tx: null, slot, received: known ? received : null };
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

/** The coins that went from one wallet to another, out of the page about wallets or out of the one about forensics. That one knows
 *  only the slot. */
export const readTransfers = (answer: unknown, pace: number | null): Passed[] =>
  list(record(answer).transfers).flatMap((row): Passed[] => {
    const { from, to, coins, at, slot, signature: tx } = Array.isArray(row) ? { from: row[0], to: row[1], coins: row[2], at: null, slot: row[3], signature: null } : record(row);
    if (!isAddress(from) || !isAddress(to) || from === to) return [];
    return [{ from, to, coins: number(coins, 0, MANY) ?? 0, at: time(at) ?? (whole(slot) ? timeOf(whole(slot)!, answer, pace) : null), tx: signature(tx) }];
  });

/** Which of the wallets on such a page have burned some of the coins, and where that can be seen. */
export const readBurns = (answer: unknown, pace: number | null): Burn[] =>
  list(record(answer).burned).flatMap((row): Burn[] => {
    const { wallet, at, slot, signature: tx } = record(row);
    return isAddress(wallet) ? [{ wallet, at: time(at) ?? (whole(slot) ? timeOf(whole(slot)!, answer, pace) : null), tx: signature(tx) }] : [];
  });

/** `/market/marks/<mint>`: who was there first. Null if nobody knows, for a list without a number may lack somebody. */
export function readSnipers(answer: unknown): string[] | null {
  const { count, wallets } = record(record(answer).early);
  const named = list(wallets).filter(isAddress);
  return whole(count) === null && !named.length ? null : named;
}

/** `/market/line/<mint>`: how many more there are than an hour and a day ago, by the engine alone. It counts them in every minute in which
 *  the coin is traded, so it knows nothing of a longer silence. */
export function readLine(answer: unknown): Past {
  const { at, holders, hour, day, points } = record(answer);
  const [now, last, all] = [time(at), time(list(list(points).at(-1))[0]), whole(holders)];
  const more = (before: unknown, hours: number) => {
    const then = whole(before);
    return now === null || last === null || now - last > hours * 3_600_000 || all === null || then === null ? null : all - then;
  };
  return { hour: more(hour, 1), day: more(day, 24) };
}

/** How many there are by now: as many as were counted, and those who have come since then by the engine. An answer that a browser has kept
 *  may be from before the engine's number was in it. */
export function countNow({ count, books }: Pick<Head, "count"> & Partial<Pick<Head, "books">>, engine: number | null): number | null {
  if (count === null) return engine;
  return Math.max(count + (engine === null || books == null ? 0 : engine - books), 0);
}

/** What serves many: an exchange or the like, or an address that belongs to a program. */
export type Stranger = { kind: "exchange" | "program"; name: string };
/** Those that the map has found among the holders. pump.fun's agent has a part of its own. */
export const strangersOf = (places: Picture["places"]) => places.flatMap(({ address, kind, name, share }) => ((kind === "exchange" || kind === "program") && address !== MAYHEM_AGENT ? [{ address, kind, name, share }] : []));
/** They go by these where nobody knows a better name. */
export const NAMELESS: readonly string[] = ["Program", "Service", "Exchange"];
/** What there is to say about them. */
export const SERVES: Record<Stranger["kind"], string> = {
  exchange: "An exchange or a service like one: its coins and its trades are those of its customers.",
  program: "An address of a program. Nobody has a key to it, and whatever it does, it does for somebody else.",
};

/** The largest holders by the map, which is there first: what they have, and who belongs together. All else is still on its way. */
export function fromMap({ bubbles, places, groups, maker, supply }: Pick<Picture, "bubbles" | "places" | "groups" | "maker" | "supply">): Row[] {
  const tied = new Map(groups.filter((one) => !isAlike(one)).flatMap(({ id, name, colour, proven, wallets }) => wallets.map((wallet) => [wallet, { id, name, colour, kind: proven ? "bundle" : "linked" }] as [string, Tied])));
  const owners = [...bubbles.map(({ address, held }) => ({ address, kind: "wallet" as const, name: null, held })), ...strangersOf(places).map(({ address, name, share }) => ({ address, kind: "vault" as const, name, held: share }))];
  let people = 0;
  return owners
    .flatMap(({ held, ...one }) => (held && !isGone(held) ? [{ ...one, held }] : []))
    .sort((a, b) => b.held - a.held)
    .slice(0, 100)
    .map(({ address, kind, name, held }): Row => {
      const group = tied.get(address) ?? null;
      const marks = MARKS.filter((mark) => (mark === "dev" ? address === maker : mark === "bundled" ? group?.kind === "bundle" : mark === "linked" ? group : mark === "whale" && kind === "wallet" && held >= WHALE));
      return { address, place: kind === "wallet" ? ++people : null, kind, name, coins: (held / 100) * supply, sol: null, did: null, from: null, came: null, marks, tied: group };
    });
}

// ---- Both together

/** The same amount, but for what is lost when a number is written down. */
const same = (a: number, b: number, of = 0) => Math.abs(a - b) <= 1e-6 * Math.max(a, b, of);
/** The books and an account may be read some seconds apart. */
const ABOUT = 10_000;

/** What somebody did, next to the coins that he had `at` a time. If the books have another amount than the chain, they lack something, and
 *  their sums are the least it can be. Whoever has traded since then has another one by now, and that says nothing against them. Coins that
 *  came without a trade cost what nobody here knows, and as soon as he sells nobody can tell which ones went. */
export function matched({ holds, ...did }: Booked, coins: number, supply: number, at: number | null = null): Did {
  const { paid, got, bought, sold } = did;
  const received = did.received ?? 0;
  const lacking: Did = { ...did, part: true, entry: null, realized: null, gain: null };
  if (holds === null) return lacking;
  if (!same(holds, coins, Math.max(bought ?? 0, received))) {
    if (did.part || at === null || did.last === null || did.last <= at - ABOUT) return lacking;
    did.left = holds;
  }
  if (bought === null) return did;
  // Of an older coin he may have had some before the books begin, and nobody says what came without a trade. If all that he has and has
  // sold was bought since, he had none.
  if (did.part && did.received === null && coins + (sold ?? 0) > bought * (1 + 1e-5)) return lacking;
  if (!paid || !bought) return { ...did, entry: null, realized: null };
  const cost = paid / bought;
  return { ...did, entry: did.entry ?? cost * supply, realized: received > bought / 100 && sold ? null : (did.realized ?? (got ?? 0) - (sold ?? 0) * cost) };
}

/** Whether somebody who has nothing left has sold it. He may have sent it to somebody else. */
export const soldAll = ({ coins, did }: Pick<Row, "coins" | "did">): boolean => coins < 1e-6 && !!did?.sells && did.sold !== null && did.bought !== null && did.sold >= 0.99 * (did.bought + (did.received ?? 0));

/** `realized` and `open` are null where only the sum of the two is known. */
export type Profit = { realized: number | null; open: number | null; all: number | null; percent: number | null };

/** What a coin costs. Where next to no money lies behind its price it has no market cap, and then nobody's coins are worth anything that
 *  could be told. */
export const priceOf = (market: Pick<Market, "price" | "cap" | "supply"> | null): number | null => (!market || (market.cap === null && market.supply !== null) ? null : market.price);

/** In dollars what a wallet has made with the coins that it sold, and what those have gained by now that it bought and still
 *  has. Null if that is not known. */
export function profitOf({ did, coins }: Pick<Row, "coins" | "did">, price: number | null, supply: number): Profit | null {
  if (!did) return null;
  if (did.entry === null || did.realized === null) return did.gain ? { realized: null, open: null, all: did.gain.usd, percent: did.gain.percent } : null;
  const [cost, sold] = [did.entry / supply, did.sold ?? 0];
  const own = Math.min(did.left ?? coins, Math.max((did.bought ?? 0) - sold, 0));
  const open = !own ? 0 : price === null ? null : own * (price - cost);
  const all = open === null ? null : did.realized + open;
  return { realized: did.realized, open, all, percent: all === null || !(sold + own) ? null : (all / ((sold + own) * cost)) * 100 };
}

/** How the supply is spread: over the people from the largest down, `count` of them in all, and over what belongs to none of them. */
export function spreadOf(rows: Pick<Row, "coins">[], apart: Apart[], supply: number, count: number | null): Spread {
  const part = (some: { coins: number }[]): Part => ({ wallets: some.length, share: Math.min((some.reduce((all, { coins }) => all + coins, 0) / supply) * 100, 100) });
  const others = Object.fromEntries(Object.entries(APART).map(([name, kinds]) => [name, part(apart.filter(({ kind }) => (kinds as readonly string[]).includes(kind)))])) as Record<keyof typeof APART, Part>;
  const [top10, top50, top100] = [part(rows.slice(0, 10)), part(rows.slice(10, 50)), part(rows.slice(50, 100))];
  const named = [top10, top50, top100];
  const share = Math.max([...named, ...Object.values(others)].reduce((left, one) => left - one.share, 100), 0);
  return { top10, top50, top100, ...others, rest: { wallets: Math.max((count ?? rows.length) - named.reduce((all, { wallets }) => all + wallets, 0), 0), share } };
}

/** Most of a year. A day farther away than that needs its year. */
const FAR_MS = 330 * 86_400_000;
export const dayOf = (at: number, now = at) => new Date(at).toLocaleDateString("en-US", { month: "short", day: "numeric", ...(Math.abs(at - now) > FAR_MS ? { year: "numeric" } : {}) });
/** Until when a lock holds. */
export function lockSays({ from, until, cancelable }: Lock, now: number): string {
  if (until <= now) return `Free since ${dayOf(until, now)}`;
  // Where everything comes at once, the first coins do so with the last ones.
  return `Locked until ${dayOf(until, now)}${from !== null && until - from > 3_600_000 ? ", bit by bit" : ""}${cancelable ? ", can be ended before" : ""}`;
}

/** What nobody knows stands at the end, whichever way the rest goes. */
const inOrder = (up: boolean) => (a: number | null, b: number | null) => (a === null || b === null ? Number(a === null) - Number(b === null) : up ? a - b : b - a);

/** Whoever is not among the first buyers of the tape came after all of them. */
const LATER = 1e6;
/** A sniper whose block nobody wrote down reads "At once", so he stands behind the first block and before all that have a time. */
const AT_ONCE = LATER + 0.5;
/** Puts rows in another order. Those that are alike in it stay as they were. That nobody has seen somebody buy or sell says nothing
 *  if not all of its trades were seen. */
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
    bought: ({ did }) => (did?.buys || did?.part === false ? did.paid : null),
    sold: ({ did }) => (did?.sells || did?.part === false ? did.got : null),
    profit: (row) => profitOf(row, price, supply)?.all ?? null,
    // Whoever has held it longest came first.
    held: ({ did }) => (did?.first && !did.part ? -did.first : null),
    traded: ({ did }) => did?.last ?? null,
    sol: ({ sol }) => sol,
    came: ({ came, marks }) => (came ? -(came.turn ?? LATER + (came.slots ?? 0)) : marks.includes("sniper") ? -AT_ONCE : null),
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
