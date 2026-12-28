import type { Metadata } from "next";
import { Page } from "@/components/Page";
import { Reach } from "@/components/Reach";

export const metadata: Metadata = { title: "Reach, Blood Client" };

export default function At() {
  return (
    <Page picture="reach" title="Reach" lead="Every dot is a node, placed by how long its answer takes to come back. It flashes when an answer lands.">
      <Reach />
    </Page>
  );
}
