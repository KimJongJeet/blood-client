"use client";

import { useEffect, useState } from "react";
import { page } from "@/lib/jupiter";
import { SOL_MINT, USDC_MINT } from "@/lib/token";
import { findToken } from "@/lib/tokens";

/** Where a coin is traded most: the pool, or the account of its curve, the exchange it belongs to, and the symbol of what
 *  the coin is paired with there. */
export type Place = { pool: string; curve: boolean; dex: string; symbol: string };

const NAMES: Record<string, string> = { "swap.pump.fun": "PumpSwap" };
const SYMBOLS: Record<string, string> = { [SOL_MINT]: "SOL", [USDC_MINT]: "USDC" };

/** The account that a coin of pump.fun trades with until its curve is full. Its address follows from the coin's. */
async function curveOf(mint: string): Promise<string> {
  const { PublicKey } = await import("@solana/web3.js");
  const seeds = [new TextEncoder().encode("bonding-curve"), new PublicKey(mint).toBytes()];
  return PublicKey.findProgramAddressSync(seeds, new PublicKey("6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P"))[0].toBase58();
}

/** Jupiter's word on that. Asked for again now and then, because a coin that leaves its curve moves to another pool. */
export function usePlace(mint: string): Place | null {
  const [place, setPlace] = useState<Place | null>(null);
  useEffect(() => {
    let [gone, found] = [false, false];
    const look = async () => {
      if (found && document.hidden) return;
      try {
        const first = ((await page(`pools?assetIds=${mint}`)) as { pools?: { id: string; dex?: string; quoteAsset?: string }[] }).pools?.[0];
        if (!first?.quoteAsset || gone) return;
        found = true;
        const quote = first.quoteAsset;
        const symbol = SYMBOLS[quote] ?? (SYMBOLS[quote] = (await findToken(quote))?.symbol ?? "");
        // Jupiter gives a coin on the curve its own address for a pool.
        const curve = first.id === mint;
        const pool = curve ? await curveOf(mint) : first.id;
        if (!gone) setPlace({ pool, curve, dex: NAMES[first.dex ?? ""] ?? first.dex ?? "", symbol });
      } catch {
        // The next look finds it.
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
