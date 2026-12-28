import type { Metadata } from "next";
import { Page } from "@/components/Page";
import { Nodes } from "@/components/Nodes";

export const metadata: Metadata = { title: "Nodes, Blood Client" };

export default function At() {
  return (
    <Page picture="nodes" title="Nodes" lead="Every machine the node has found, with the client it runs and how long its answer takes.">
      <Nodes full />
    </Page>
  );
}
