"use client";

import type { Market } from "@/lib/market";
import { Wallets } from "./Holders";
import { useWalletInspector } from "./WalletHoverCard";

/** The wallets that made the most with the coin, whether they still have some or not. */
export function Traders(props: { mint: string; market: Market | null; safety?: unknown; onPick: (wallet: string) => void }) {
  return <Wallets who="traders" onMap={useWalletInspector()?.openMap} {...props} />;
}
