import type { Metadata } from "next";
import { Page } from "@/components/Page";
import { Record } from "@/components/Record";

export const metadata: Metadata = { title: "One record, cut open, Blood Client" };

export default function At() {
  return (
    <Page picture="record" title="One record, cut open" lead="Nodes sign what they say about themselves. This one just arrived, passed the check and was read byte by byte.">
      <Record />
    </Page>
  );
}
