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
}

const EMPTY: Holdings = { owner: null, sol: null, tokens: [] };
const PACE_MS = 15_000;
const holdings = createStore<Holdings>(EMPTY);
let readers = 0;
let timer: ReturnType<typeof setInterval> | undefined;

export async function readHoldings(): Promise<void> {
  const owner = wallet.get().address;
  if (!owner) return holdings.set(EMPTY);
  if (holdings.get().owner !== owner) holdings.set({ ...EMPTY, owner });
  try {
    const { sol, tokens } = await ask<{ sol: string; tokens: Held[] }>(`/api/wallet/${owner}`);
    if (wallet.get().address === owner) holdings.set({ owner, sol: BigInt(sol), tokens });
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
export function amountOf({ sol, tokens }: Holdings, { mint }: Token): bigint | null {
  if (sol === null) return null;
  return mint === SOL_MINT ? sol : BigInt(tokens.find((one) => one.mint === mint)?.amount ?? 0);
}
