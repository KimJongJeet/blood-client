import type { Metadata } from "next";
import { Page } from "@/components/Page";
import { Roadmap } from "@/components/Roadmap";

export const metadata: Metadata = {
  title: "Technical Roadmap | Blood Client",
  description:
    "What of Blood Client runs today, what is being built, and what comes after that.",
};

export default function At() {
  return (
    <Page
      picture="roadmap"
      title="Technical Roadmap"
      lead="What runs today, what is being built, and what comes after that."
    >
      <Roadmap full />
    </Page>
  );
}
