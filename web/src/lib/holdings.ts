"use client";

import { useEffect } from "react";
import { ask } from "./ask";
import { afterAnswer, afterSwap, UNREAD, type WalletAnswer, type WalletSnapshot } from "./instant-balance";
import type { Quote } from "./quote";
import { createStore } from "./store";
import { SOL_MINT, type Token } from "./token";
import { wallet } from "./wallet";

// What the connected wallet holds. One reader for the whole page.

interface Holdings extends Omit<WalletSnapshot, "address"> {
  owner: string | null;
}

const holdingsOf = ({ address, ...rest }: WalletSnapshot): Holdings => ({ owner: address, ...rest });
const snapshotOf = ({ owner, ...rest }: Holdings): WalletSnapshot => ({ address: owner, ...rest });

const EMPTY = holdingsOf(UNREAD);
const PACE_MS = 15_000;
const holdings = createStore<Holdings>(EMPTY);
let readers = 0;
let timer: ReturnType<typeof setInterval> | undefined;

export async function readHoldings(): Promise<void> {
  const owner = wallet.get().address;
  if (!owner) return holdings.set(EMPTY);
  if (holdings.get().owner !== owner) holdings.set({ ...EMPTY, owner });
  try {
    const answer = await ask<WalletAnswer>(`/api/wallet/${owner}`);
    if (wallet.get().address === owner) holdings.set((before) => holdingsOf(afterAnswer(owner, answer, snapshotOf(before))));
  } catch {
    // What is shown stays; the next round asks again.
  }
}

/** Shows at once what a swap of this wallet has changed. */
export const showSwap = (owner: string, slot: number, quote: Quote): void =>
  holdings.set((before) => (before.owner === owner ? holdingsOf(afterSwap(slot, quote, snapshotOf(before))) : {}));

export function useHoldings(): Holdings {
  const { address } = wallet.use();
  useEffect(() => void readHoldings(), [address]);
  useEffect(() => {
    readers++;
    timer ??= setInterval(() => void (document.hidden || readHoldings()), PACE_MS);
    return () => {
      if (--readers) return;
      clearInterval(timer);
      timer = undefined;
    };
  }, []);
  const held = holdings.use();
  return held.owner === address ? held : EMPTY;
}

/** How much of a token there is, or null while nobody knows. SOL counts as itself, not as the token made of it. */
export function amountOf({ sol, tokens, whole }: Holdings, { mint }: Token): bigint | null {
  if (sol === null || mint === SOL_MINT) return sol;
  const held = tokens.find((one) => one.mint === mint);
  return held ? BigInt(held.amount) : whole ? 0n : null;
}
