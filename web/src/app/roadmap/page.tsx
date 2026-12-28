import type { Metadata } from "next";
import { Page } from "@/components/Page";
import { Roadmap } from "@/components/Roadmap";

export const metadata: Metadata = { title: "Roadmap, Blood Client" };

export default function At() {
  return (
    <Page picture="roadmap" title="Roadmap" lead="What works today, and what comes next.">
      <Roadmap full />
    </Page>
  );
}
