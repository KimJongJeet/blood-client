import type { Metadata } from "next";
import { Page } from "@/components/Page";
import { Record } from "@/components/Record";

export const metadata: Metadata = { title: "One record, cut open, Blood Client" };

export default function At() {
  return (
    <Page picture="record" title="One record, cut open" lead="It just came in from another node. This is every byte of it.">
      <Record />
    </Page>
  );
}
