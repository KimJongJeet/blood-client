"use client";

import { useEffect, useState } from "react";
import { ourPools } from "@/lib/ours";

/** Where a coin is traded most: the pool, or the account of its curve, the exchange it belongs to, and the symbol of what
 *  the coin is paired with there. */
export type Place = { pool: string; curve: boolean; dex: string; symbol: string };

const NAMES: Record<string, string> = { "swap.pump.fun": "PumpSwap" };
/** The names that our engine gives to the curves of the launchpads. */
const CURVE = /curve|\bdbc\b|launchlab/i;

/** Primary pool resolved strictly from our own Blood Node (`/api/market/pools/[mint]`). */
export function usePlace(mint: string): Place | null {
  const [place, setPlace] = useState<Place | null>(null);
  useEffect(() => {
    let [gone, found] = [false, false];
    const look = async () => {
      if (found && document.hidden) return;
      try {
        const res = await ourPools(mint);
        const first = res?.pools?.[0];
        if (!first?.address || gone) return;
        found = true;
        const dex = NAMES[first.dex] ?? first.dex;
        const curve = CURVE.test(dex);
        if (!gone) setPlace({ pool: first.address, curve, dex, symbol: first.against || "SOL" });
      } catch {
        // Retry on the next interval.
      }
    };
    void look();
    const timer = setInterval(look, 45_000);
    return () => {
      gone = true;
      clearInterval(timer);
    };
  }, [mint]);
  return place;
}
