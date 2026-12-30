"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { ask, Said, sleep } from "./ask";
import { polled } from "./polled";
import type { PoolView } from "./token";
import { wire } from "./wire";

// Every pool, for the swap card and the pools page. One reader for the whole page.

const PACE_MS = 8_000;
let last: { at: number; pools: PoolView[] | null } = { at: 0, pools: null };

async function read(patience?: number): Promise<PoolView[]> {
  const answer = await wire("/api/pools", patience);
  if (!answer.ok) throw new Error(`/api/pools says ${answer.status}`);
  const { pools } = (await answer.json()) as { pools: PoolView[] };
  last = { at: Date.now(), pools };
  return pools;
}

const reader = polled<PoolView[] | null>(PACE_MS, null, async (_, had) => {
  const pools = await read(had ? PACE_MS / 2 : undefined);
  return () => pools;
});

/** Null until the first answer. */
export const usePools = (): PoolView[] | null => reader.use("all");

/** For somebody who buys at this moment. Null if they could not be read yet. */
export const readPools = async (): Promise<PoolView[] | null> => (Date.now() - last.at < PACE_MS / 2 ? last.pools : read().catch(() => last.pools));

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
