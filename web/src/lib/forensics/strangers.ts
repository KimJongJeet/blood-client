import type { Holding } from "./judge.ts";

// Who in the books of a coin is no person. The till of a market that the engine does not know takes and gives coins like a friend
// does, and so does the purse of an exchange. Their customers have nothing to do with one another.

/** `program`: nobody has a key to it. `service`: an exchange, a bridge or the like, whose coins are those of its customers.
 *  `unknown`: it may serve many, and nobody can tell. It is a holder like the others, but it ties nobody. */
export type Stranger = "program" | "service" | "unknown";
export const STRANGE: Record<Stranger, Holding["place"]> = { program: { kind: "program", name: "Program" }, service: { kind: "exchange", name: "Service" }, unknown: null };

/** Whoever has paid so many wallets their first SOL serves strangers. */
const PAID = 100;
/** So many accounts for coins a person gets only from those who send around rubbish. With so many lamports beside them, and without
 *  a single trade, they are the safe of an exchange. */
export const ACCOUNTS = 1_000;
const SAFE = 10_000e9;
/** Whoever exchanged coins with so many here ties nobody while nobody can tell who it is. */
export const SEVERAL = 3;

/** `paid` is how many wallets it has given their first SOL, `trades` how often it traded, `many` whether it has all these accounts. */
export type Looked = { paid: number; trades: number; many: boolean };

/** Null is a person. */
export function strangerBy(looked: Looked | null, lamports: number, partners: number): Stranger | null {
  if (!looked) return partners >= SEVERAL ? "unknown" : null;
  if (looked.paid >= PAID || (looked.many && lamports >= SAFE && !looked.trades)) return "service";
  return looked.many ? "unknown" : null;
}
