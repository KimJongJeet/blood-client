import type { Metadata } from "next";
import { Page } from "@/components/Page";
import { Replay } from "@/components/Replay";

export const metadata: Metadata = { title: "Replay, Blood Client" };

export default function At() {
  return (
    <Page
      picture="verify"
      title="Replay"
      lead="Our own sBPF virtual machine written in Blood executes live Solana transactions straight out of every verified block to compute prices, trades and charts directly from the chain."
    >
      <Replay />
    </Page>
  );
}
