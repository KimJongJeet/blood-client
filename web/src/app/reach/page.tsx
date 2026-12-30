import type { Metadata } from "next";
import { Page } from "@/components/Page";
import { Reach } from "@/components/Reach";

export const metadata: Metadata = { title: "Reach, Blood Client" };

export default function At() {
  return (
    <Page picture="reach" title="Reach" lead="Every dot is a node. It flashes when it answers.">
      <Reach />
    </Page>
  );
}
