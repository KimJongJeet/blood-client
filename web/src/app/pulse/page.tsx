import type { Metadata } from "next";
import { Page } from "@/components/Page";
import { Pulse } from "@/components/Pulse";

export const metadata: Metadata = { title: "Pulse, Blood Client" };

export default function At() {
  return (
    <Page picture="pulse" title="Pulse" lead="One beat is one second of traffic.">
      <Pulse />
    </Page>
  );
}
