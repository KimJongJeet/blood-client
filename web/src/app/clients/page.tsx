import type { Metadata } from "next";
import { Page } from "@/components/Page";
import { Count } from "@/components/Count";

export const metadata: Metadata = { title: "Blood count, Blood Client" };

export default function At() {
  return (
    <Page picture="clients" title="Blood count" lead="What the nodes of Solana run.">
      <Count />
    </Page>
  );
}
