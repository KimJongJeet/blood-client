import { isAddress, list, number, record, share, text, whole } from "./market-read.ts";

// What becomes of the fees of a coin that burns with them or pays its holders. Every such coin has a wallet of its own with us,
// and whenever a SOL has gathered there it goes round once. Nothing here needs a browser, so the tests can run it.

/** Once round: a burn, or a payment to everybody who holds the coin. */
export type Round = {
  at: number;
  /** The coins that were burned, or the SOL that were paid. It grows for a moment. */
  amount: number;
  /** What it was worth, in SOL. */
  sol: number;
  /** How many were paid. */
  holders: number;
  /** Its first transactions, and how many more there are. */
  signatures: string[];
  more: number;
};

export type Rounds = {
  fees: "burn" | "holders";
  /** Where the fees gather. */
  wallet: string | null;
  /** The SOL that are there for the next round, and how many it takes. */
  gathered: number | null;
  of: number;
  /** The coin that is burned, what is gone of it, which part of all its coins that is in percent, and the SOL it took. */
  burn: { mint: string; name: string; symbol: string; burned: number; share: number | null; sol: number } | null;
  /** The SOL that the holders got, and how many they were. */
  paid: { sol: number; holders: number } | null;
  /** The newest first. */
  rounds: Round[];
};

const SIGNATURE = /^[1-9A-HJ-NP-Za-km-z]{64,90}$/;
/** So many transactions of a round are named: a burn has one or two, a payment has one for every few holders. */
const NAMED = 2;
const MOST_ROUNDS = 200;
/** Some coins have a supply of many quadrillions. */
const MANY = 1e24;

function roundOf(raw: unknown): Round[] {
  const { at, sol, amount, holders, signatures } = record(raw);
  const [when, worth] = [number(at), number(sol)];
  if (!when || worth === null) return [];
  const all = list(signatures).filter((one): one is string => typeof one === "string" && SIGNATURE.test(one));
  return [{ at: when, amount: number(amount, 0, MANY) ?? 0, sol: worth, holders: whole(holders) ?? 0, signatures: all.slice(0, NAMED), more: Math.max(all.length - NAMED, 0) }];
}

/** The tab in the page of a coin: what it is called, and how many rounds there were as long as the service still names all of them. */
export const roundsTab = (all: Rounds | null) => ({
  name: all && (all.fees === "burn" ? "Burns" : "Payouts"),
  count: all && all.rounds.length < MOST_ROUNDS ? all.rounds.length || null : null,
});

/** What our service says of a coin, or null if that is nothing one could show. */
export function readRounds(answer: unknown): Rounds | null {
  const { fees, wallet, gathered, burn, paid, rounds } = record(answer);
  if (fees !== "burn" && fees !== "holders") return null;
  const [there, gone, given] = [record(gathered), record(burn), record(paid)];
  return {
    fees,
    wallet: isAddress(wallet) ? wallet : null,
    gathered: number(there.sol),
    of: number(there.of) || 1,
    burn: fees === "burn" && isAddress(gone.mint) ? { mint: gone.mint, name: text(gone.name, 40), symbol: text(gone.symbol, 14), burned: number(gone.burned, 0, MANY) ?? 0, share: share(gone.share), sol: number(gone.sol) ?? 0 } : null,
    paid: fees === "holders" ? { sol: number(given.sol) ?? 0, holders: whole(given.holders) ?? 0 } : null,
    rounds: list(rounds).slice(0, MOST_ROUNDS).flatMap(roundOf).sort((a, b) => b.at - a.at),
  };
}
