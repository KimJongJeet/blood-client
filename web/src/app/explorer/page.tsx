import type { Metadata } from "next";
import { ExplorerHome } from "@/components/explorer/ExplorerHome";
import { Page } from "@/components/Page";

export const metadata: Metadata = {
  title: "Blood Explorer, Blood Client",
  description:
    "Blocks, transactions, wallets, terminal attribution, anti-masking spoofs, and live SOL funding trails read straight from our Blood node and sBPF runtime.",
};

export default function ExplorerPage() {
  return (
    <Page
      picture="verify"
      title="Blood Explorer"
      lead="Blocks, transactions, wallets, terminal spoofs, and live SOL funding trails."
    >
      <ExplorerHome />
    </Page>
  );
}
