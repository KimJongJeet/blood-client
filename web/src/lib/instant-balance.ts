import { withOld } from "./holdings";
import { type Held, nice, SOL_MINT, toNumber } from "./token";

// What the panel of the Instant Wallet knows about a wallet, and what it may say about it.

/** What `/api/wallet` answers. `complete` is false if there may be more tokens than these. */
export interface WalletAnswer {
  sol: string;
  tokens: Held[];
  complete: boolean;
}

export interface WalletSnapshot {
  address: string | null;
  sol: bigint | null;
  tokens: Held[];
  /** Whether that is every token there is in the wallet. */
  whole: boolean;
}

export const UNREAD: WalletSnapshot = { address: null, sol: null, tokens: [], whole: false };
/** Less than this is what a wallet keeps after it was emptied. */
const DUST = 1_000_000n; // 0.001 SOL

/** The wallet after one more answer. A list that may lack some takes nothing away that was there before. */
export function afterAnswer(address: string, { sol, tokens, complete }: WalletAnswer, before: WalletSnapshot): WalletSnapshot {
  return {
    address,
    sol: BigInt(sol),
    tokens: complete || before.address !== address ? tokens : withOld(tokens, before.tokens),
    whole: complete,
  };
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
