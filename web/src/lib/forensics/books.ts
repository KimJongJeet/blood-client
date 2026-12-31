import { isAddress, list, number, record, whole } from "../market-read.ts";

// What our engine wrote down about a coin's buyers while it ran the blocks: who bought together, who paid whom, who passed
// coins on. `/market/bundles/<mint>` is read here, with care. What the engine does not know is null, and it stays null.

/** `tx`: several bought in one transaction. `bundle`: neighbours in the block that land together or not at all, with a tip.
 *  `slot`: only the same slot, which strangers have in common, too. `side`: they stand side by side in it, on the same blockhash. */
export type Kind = "tx" | "bundle" | "slot" | "side";

/** `by`: which of the group's signatures it was. */
export type Buy = { wallet: string; coins: number; paid: number; by: number };
export type Bought = {
  id: string;
  kind: Kind;
  at: number;
  txs: number;
  signatures: string[];
  payers: string[];
  /** What was paid for landing together, and to whom, and how many of the transactions paid it. */
  tip: { lamports: number; signature: string; payer: string | null; to: string | null } | null;
  tips: number;
  /** The creator is one of them. */
  maker: boolean;
  /** How many wallets. There may be fewer rows. */
  of: number;
  coins: number;
  paid: number;
  buys: Buy[];
};

/** What one wallet did with the coin. `paid` and `got` are in what the coin trades against. */
export type Trader = {
  wallet: string;
  held: number | null;
  buys: number | null;
  sells: number | null;
  bought: number | null;
  sold: number | null;
  paid: number | null;
  got: number | null;
  paidUsd: number | null;
  gotUsd: number | null;
  /** There is more than the engine has seen, so the sums are the least it can be. */
  part: boolean;
  first: number | null;
  firstSlot: number | null;
  firstSignature: string | null;
  received: number | null;
  gave: number | null;
  maker: boolean;
};

/** Where a wallet's first SOL came from. `children`: how many wallets the funder has started, `hub`: an exchange, a bridge or a program. */
export type Funding = { wallet: string; funder: string; sol: number; at: number | null; signature: string | null; children: number | null; hub: boolean };
export type Passed = { from: string; to: string; coins: number; times: number; at: number | null; signature: string | null };
export type Collected = { to: string; sol: number; children: number | null; hub: boolean; from: { wallet: string; sol: number; at: number | null; signature: string | null }[] };
/** `who` is a place in `traders`. Coins above zero were bought, below zero sold, and `money` is what was paid or got for them. */
export type Move = { who: number; at: number; coins: number; money: number | null };

export type Books = {
  at: number;
  /** What a SOL costs in dollars. */
  sol: number | null;
  mint: string;
  /** What the coin trades against. Null is SOL. */
  pair: string | null;
  maker: string | null;
  supply: number;
  price: number | null;
  launch: { slot: number; at: number; signature: string | null } | null;
  /** How many seconds a slot takes. */
  pace: number;
  /** Kinds of groups that the engine looked for from the coin's first block on. */
  seen: { tx: boolean; bundle: boolean };
  groups: Bought[];
  traders: Trader[];
  funders: Funding[];
  passed: Passed[];
  collected: Collected[];
  moves: Move[];
  /** From when on the moves are complete, and until when: null is now. */
  movesSince: number | null;
  movesUntil: number | null;
};

/** Whether every trade since the first one is in the list. If not, the most that somebody had is at least what the list says. */
export const isListed = ({ launch, movesSince }: { launch: { at: number } | null; movesSince: number | null }) => launch !== null && movesSince !== null && movesSince <= launch.at + 1;

const MANY = 1e24;
const SIGNATURE = /^[1-9A-HJ-NP-Za-km-z]{64,90}$/;
const signature = (v: unknown) => (typeof v === "string" && SIGNATURE.test(v) ? v : null);
const address = (v: unknown) => (isAddress(v) ? v : null);
const coins = (v: unknown) => number(v, 0, MANY);
const time = (v: unknown) => whole(v) || null;
const yes = (v: unknown) => v === 1 || v === true;

/** A block gives its time in whole seconds, so two of them tell the pace only if they lie so many seconds apart. */
const APART = 120;
/** So long a slot took over the twelve hours before December 31, 2026. */
const PACE = 0.2164;
/** How many seconds a slot takes between two blocks. If they are too close together, it is what was measured last. */
export function paceOf(first: { slot: number; at: number } | null, slot: number | null, at: number | null): number {
  const pace = first && slot && at && at - first.at >= APART ? (at - first.at) / (slot - first.slot) : 0;
  return pace > 0.05 && pace < 2 ? pace : PACE;
}

const KINDS: readonly string[] = ["tx", "bundle", "slot"];

function readGroup(raw: unknown): Bought[] {
  const one = record(raw);
  const at = time(one.at);
  if (!KINDS.includes(String(one.kind)) || at === null) return [];
  const signatures = list(one.signatures).map(signature);
  const buys = list(one.wallets).flatMap((row): Buy[] => {
    const [wallet, much, paid, by] = list(row);
    return isAddress(wallet) ? [{ wallet, coins: coins(much) ?? 0, paid: coins(paid) ?? 0, by: whole(by) ?? 0 }] : [];
  });
  const wallets = new Set(buys.map(({ wallet }) => wallet));
  if (!buys.length || signatures.some((one) => one === null)) return [];
  const tip = record(one.tip);
  const tipped = signature(tip.signature);
  return [{
    id: String(one.id).slice(0, 80),
    kind: one.kind === "slot" && one.why === "neighbours" ? "side" : (one.kind as Kind),
    at,
    txs: whole(one.txs) ?? signatures.length,
    signatures: signatures as string[],
    payers: list(one.payers).filter(isAddress),
    tip: tipped ? { lamports: whole(tip.lamports) ?? 0, signature: tipped, payer: address(tip.payer), to: typeof tip.to === "string" && tip.to ? tip.to.slice(0, 24) : null } : null,
    tips: whole(one.tips) ?? 0,
    maker: yes(one.maker),
    of: Math.max(whole(one.of) ?? 0, wallets.size),
    coins: coins(one.coins) ?? buys.reduce((sum, buy) => sum + buy.coins, 0),
    paid: coins(one.paid) ?? buys.reduce((sum, buy) => sum + buy.paid, 0),
    buys,
  }];
}

function readTrader(raw: unknown): Trader[] {
  const one = record(raw);
  if (!isAddress(one.wallet)) return [];
  return [{
    wallet: one.wallet,
    held: coins(one.held),
    buys: whole(one.buys),
    sells: whole(one.sells),
    bought: coins(one.bought),
    sold: coins(one.sold),
    paid: coins(one.paid),
    got: coins(one.got),
    paidUsd: number(one.paidUsd),
    gotUsd: number(one.gotUsd),
    part: yes(one.part),
    first: time(one.first),
    firstSlot: time(one.firstSlot),
    firstSignature: signature(one.firstSignature),
    received: coins(one.received),
    gave: coins(one.gave),
    maker: yes(one.maker),
  }];
}

/** The engine's page, or null if this is none. */
export function readBooks(answer: unknown): Books | null {
  const page = record(answer);
  const supply = coins(page.supply);
  if (!isAddress(page.mint) || !supply || !Array.isArray(page.groups)) return null;
  const raw = record(page.launch);
  const born = time(raw.slot);
  const launch = born === null ? null : { slot: born, at: time(raw.at) ?? 0, signature: signature(raw.signature) };
  // The rows of moves name a trader by its place in the engine's list, so none may be dropped from it before they are read.
  const rows = list(page.wallets).map(readTrader);
  const places = new Map<number, number>();
  const traders = rows.flatMap((row, i) => (row.length ? (places.set(i, places.size), row) : []));
  return {
    at: time(page.at) ?? 0,
    sol: number(page.sol) || null,
    mint: page.mint,
    pair: address(page.pair),
    maker: address(page.maker),
    supply,
    price: number(page.price) || null,
    launch,
    pace: paceOf(launch, whole(page.knownSlot), whole(page.known)),
    seen: { tx: yes(record(page.seen).tx), bundle: yes(record(page.seen).bundle) },
    groups: page.groups.flatMap(readGroup),
    traders,
    funders: list(page.funders).flatMap((raw): Funding[] => {
      const one = record(raw);
      if (!isAddress(one.wallet) || !isAddress(one.funder) || one.wallet === one.funder) return [];
      return [{ wallet: one.wallet, funder: one.funder, sol: coins(one.sol) ?? 0, at: time(one.at), signature: signature(one.signature), children: whole(one.children), hub: yes(one.hub) }];
    }),
    passed: list(page.transfers).flatMap((raw): Passed[] => {
      const one = record(raw);
      if (!isAddress(one.from) || !isAddress(one.to) || one.from === one.to) return [];
      return [{ from: one.from, to: one.to, coins: coins(one.coins) ?? 0, times: whole(one.times) ?? 1, at: time(one.at), signature: signature(one.signature) }];
    }),
    collected: list(page.collectors).flatMap((raw): Collected[] => {
      const one = record(raw);
      const from = list(one.from).flatMap((row) => {
        const [wallet, sol, at, , seal] = list(row);
        return isAddress(wallet) ? [{ wallet, sol: coins(sol) ?? 0, at: time(at), signature: signature(seal) }] : [];
      });
      return isAddress(one.to) && from.length ? [{ to: one.to, sol: coins(one.sol) ?? 0, children: whole(one.children), hub: yes(one.hub), from }] : [];
    }),
    moves: list(page.moves).flatMap((row): Move[] => {
      const [who, at, much, money] = list(row);
      const [place, when] = [places.get(Number(who)), time(at)];
      return place !== undefined && when !== null && typeof much === "number" && Math.abs(much) < MANY ? [{ who: place, at: when, coins: much, money: coins(money) }] : [];
    }),
    movesSince: time(page.movesSince),
    movesUntil: null,
  };
}
