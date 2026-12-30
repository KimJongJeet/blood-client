import type { Quote } from "./quote";
import { type Held, nice, SOL_MINT, toNumber } from "./token";

// What this page knows about a wallet, and what the panel of the Instant Wallet may say about it.

/** What `/api/wallet` answers. `complete` is false if there may be more tokens than these. */
export interface WalletAnswer {
  sol: string;
  /** The chain keeps an account that holds nothing at all or at least this much. Null if nobody can tell. */
  least?: string | null;
  tokens: Held[];
  complete: boolean;
  /** The slot at which this is right. */
  slot: number;
}

export interface WalletSnapshot {
  address: string | null;
  sol: bigint | null;
  tokens: Held[];
  /** Whether that is every token there is in the wallet. */
  whole: boolean;
  slot: number;
}

export const UNREAD: WalletSnapshot = { address: null, sol: null, tokens: [], whole: false, slot: 0 };
/** Less than this is what a wallet keeps after it was emptied. */
const DUST = 1_000_000n; // 0.001 SOL

/** Where a list may lack some, those that were there before stay. */
const withOld = (tokens: Held[], old: Held[]): Held[] => [...tokens, ...old.filter(({ mint }) => !tokens.some((one) => one.mint === mint))];

/**
 * The wallet after one more answer. A list that may lack some takes nothing away that was there before. Without our engine the
 * balances are those of up to a minute ago, and an answer that is older than what is known already takes nothing back.
 */
export function afterAnswer(address: string, { sol, tokens, complete, slot }: WalletAnswer, before: WalletSnapshot): WalletSnapshot {
  if (before.address !== address) return { address, sol: BigInt(sol), tokens, whole: complete, slot };
  if (slot < before.slot) return before.whole ? before : { ...before, tokens: withOld(before.tokens, tokens), whole: complete };
  return { address, sol: BigInt(sol), tokens: complete ? tokens : withOld(tokens, before.tokens), whole: complete, slot };
}

/** The wallet right after a swap of its own went through, by what was agreed. Whoever has seen that block says it to the unit. */
export function afterSwap(slot: number, { from, to, pays, out }: Pick<Quote, "from" | "to" | "pays" | "out">, before: WalletSnapshot): WalletSnapshot {
  if (before.sol === null || before.slot >= slot) return before;
  const now = (mint: string, had: bigint) => {
    const has = had + (mint === to.mint ? out : 0n) - (mint === from.mint ? pays : 0n);
    return has > 0n ? has : 0n;
  };
  const tokens = withOld(before.tokens, to.mint === SOL_MINT ? [] : [{ ...to, amount: "0" }]).map((token) => ({ ...token, amount: String(now(token.mint, BigInt(token.amount))) }));
  return { ...before, sol: now(SOL_MINT, before.sol), tokens: tokens.filter(({ amount }) => amount !== "0"), slot };
}

/** Everything but SOL that is known to be in the wallet. */
export const otherTokens = ({ tokens }: Pick<WalletSnapshot, "tokens">): Held[] =>
  tokens.filter(({ mint, amount }) => mint !== SOL_MINT && BigInt(amount) > 0n);

/** What goes with a wallet when it is removed, or null if nothing is known to be in it. A list that was not read is no empty one. */
export function stillInside(wallet: Pick<WalletSnapshot, "sol" | "tokens" | "whole">): string | null {
  const count = otherTokens(wallet).length;
  const parts = [
    ...(wallet.sol !== null && wallet.sol > DUST ? [`${nice(toNumber(wallet.sol, 9))} SOL`] : []),
    ...(count > 0 ? [`${count} ${count === 1 ? "token" : "tokens"}`] : []),
  ];
  if (parts.length > 0) return `This wallet still holds ${parts.join(" and ")}.`;
  return wallet.sol === null || !wallet.whole ? "Its balance is not known right now." : null;
}
