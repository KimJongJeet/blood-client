import type { Metadata } from "next";
import { ExplorerHome } from "@/components/explorer/ExplorerHome";

export const metadata: Metadata = {
  title: "Explorer, Blood Client",
  description: "Every block, transaction, wallet and coin of Solana, read from our own node.",
};

export default function At() {
  return (
    <main className="wrap pt-6 sm:pt-7">
      <ExplorerHome />
    </main>
  );
}
