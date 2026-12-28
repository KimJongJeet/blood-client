import type { Metadata } from "next";
import { Page } from "@/components/Page";
import { Source } from "@/components/Source";

export const metadata: Metadata = { title: "The source, Blood Client" };

export default function At() {
  return (
    <Page picture="source" title="The source" lead="Before a node talks to you it asks you to sign a token. These are the lines of Blood that answer.">
      <Source />
    </Page>
  );
}
