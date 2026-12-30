"use client";

import type { Market } from "@/lib/market";
import { Wallets } from "./Holders";
import { useWalletInspector } from "./WalletHoverCard";

/** The wallets that came first, and what they have made of it. */
export function EarlyBuyers(props: { market: Market | null; safety?: unknown; onPick: (wallet: string) => void }) {
  const inspector = useWalletInspector();
  return inspector && <Wallets who="early" mint={inspector.mint} onMap={inspector.openMap} {...props} />;
}
