import type { Metadata } from "next";
import { RaceClient } from "@/components/race/RaceClient";

export const metadata: Metadata = {
  title: "Pre-Block Time Machine | Blood Client",
  description:
    "Live browser-direct WebSocket arrival race comparing wss://rpc.bloodclient.app/ws against PublicNode, Solana Mainnet, or your own Helius, Triton, QuickNode, or Shyft WSS endpoint.",
};

export default function RacePage() {
  return (
    <main className="wrap pt-6 sm:pt-7">
      <RaceClient />
    </main>
  );
}
