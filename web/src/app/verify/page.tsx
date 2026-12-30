import type { Metadata } from "next";
import { Page } from "@/components/Page";
import { RackView } from "@/components/RackView";
import { ReplayStrip } from "@/components/Replay";
import { Table } from "@/components/Table";
import { Turns } from "@/components/Turns";

export const metadata: Metadata = { title: "Verify, Blood Client" };

export default function At() {
  return (
    <Page picture="verify" title="Verify" lead="Every block of Solana, checked as it comes in.">
      <section aria-label="Every slot" className="card overflow-hidden bg-[linear-gradient(180deg,rgba(150,12,24,0.24),transparent_58%)] pt-8"><RackView /></section>
      <Table />
      <ReplayStrip className="mt-6" />
      <section aria-label="Last verified" className="card mt-6 overflow-hidden"><Turns shown={8} /></section>
    </Page>
  );
}
