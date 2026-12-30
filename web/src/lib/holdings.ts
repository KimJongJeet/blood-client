"use client";

import { useEffect } from "react";
import { ask } from "./ask";
import { createStore } from "./store";
import { type Held, SOL_MINT, type Token } from "./token";
import { wallet } from "./wallet";

// What the connected wallet holds. One reader for the whole page.

interface Holdings {
  owner: string | null;
  sol: bigint | null;
  tokens: Held[];
  /** Whether that is every token there is in the wallet. */
  whole: boolean;
}

const EMPTY: Holdings = { owner: null, sol: null, tokens: [], whole: false };
const PACE_MS = 15_000;
const holdings = createStore<Holdings>(EMPTY);
let readers = 0;
let timer: ReturnType<typeof setInterval> | undefined;

/** Where a list may lack some, those that were there before stay. */
export const withOld = (tokens: Held[], old: Held[]): Held[] => [...tokens, ...old.filter(({ mint }) => !tokens.some((one) => one.mint === mint))];

export async function readHoldings(): Promise<void> {
  const owner = wallet.get().address;
  if (!owner) return holdings.set(EMPTY);
  if (holdings.get().owner !== owner) holdings.set({ ...EMPTY, owner });
  try {
    const { sol, tokens, complete } = await ask<{ sol: string; tokens: Held[]; complete: boolean }>(`/api/wallet/${owner}`);
    if (wallet.get().address === owner) holdings.set({ owner, sol: BigInt(sol), tokens: complete ? tokens : withOld(tokens, holdings.get().tokens), whole: complete });
  } catch {
    // What is shown stays; the next round asks again.
  }
}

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
