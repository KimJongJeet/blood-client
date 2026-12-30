import type { Metadata } from "next";
import { Page } from "@/components/Page";
import { Source } from "@/components/Source";

export const metadata: Metadata = { title: "The source, Blood Client" };

export default function At() {
  return (
    <Page picture="source" title="The source" lead="The lines of Blood that answer another node.">
      <Source />
    </Page>
  );
}
