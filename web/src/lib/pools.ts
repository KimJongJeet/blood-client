"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { ask, Said, sleep } from "./ask";
import { createStore } from "./store";
import type { PoolView } from "./token";

// Every pool, for the swap card and the pools page. One reader for the whole page.

const PACE_MS = 8_000;
const store = createStore<{ pools: PoolView[] | null }>({ pools: null });
let asked = 0;

/** Null if they could not be read yet. */
export async function readPools(again = false): Promise<PoolView[] | null> {
  if (again || Date.now() - asked > PACE_MS / 2) {
    asked = Date.now();
    try {
      store.set({ pools: (await ask<{ pools: PoolView[] }>("/api/pools")).pools });
    } catch {
      asked = 0;
    }
  }
  return store.get().pools;
}

/** Null until the first answer. */
export function usePools(): PoolView[] | null {
  useEffect(() => {
    void readPools();
    const timer = setInterval(() => void (document.hidden || readPools()), PACE_MS);
    return () => clearInterval(timer);
  }, []);
  return store.use().pools;
}

/** The pools that were opened in this window. It takes up to a minute until everybody knows of a new one. */
const opened = new Set<string>();
export const poolOpened = (address: string) => void opened.add(address);

/** One pool, read again every few seconds. Undefined until the first answer, null when there is none at the address. */
export function usePool(address: string): { pool: PoolView | null | undefined; again: () => Promise<void> } {
  const [pool, setPool] = useState<PoolView | null>();
  const here = useRef(true);
  const read = useCallback(async () => {
    try {
      const answer = await ask<{ pool: PoolView }>(`/api/pools/${address}`);
      if (here.current) setPool(answer.pool);
    } catch (error) {
      // Only a clear no takes the pool off the page.
      if (here.current && !opened.has(address) && error instanceof Said && /no pool|no address/i.test(error.message)) setPool((old) => old ?? null);
    }
  }, [address]);
  useEffect(() => {
    here.current = true;
    void read();
    const timer = setInterval(() => void (document.hidden || read()), PACE_MS / 2);
    return () => {
      here.current = false;
      clearInterval(timer);
    };
  }, [read]);
  /** After a deposit: an answer that was kept for others is a moment old, so it is asked for a few times. */
  const again = useCallback(async () => {
    for (const pause of [300, 1_200, 2_000]) {
      await sleep(pause);
      await read();
    }
  }, [read]);
  return { pool, again };
}
