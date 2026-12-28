import type { Metadata } from "next";
import { Page } from "@/components/Page";
import { Count } from "@/components/Count";

export const metadata: Metadata = { title: "Blood count, Blood Client" };

export default function At() {
  return (
    <Page picture="clients" title="Blood count" lead="Which client the nodes run. A full tube would be the whole network.">
      <Count />
    </Page>
  );
}
