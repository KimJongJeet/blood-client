import type { Metadata } from "next";
import { Record } from "@/components/Record";

export const metadata: Metadata = { title: "One record, cut open, Blood Client" };

export default function At() {
  return (
    <main className="wrap pt-6 sm:pt-7">
      <Record />
    </main>
  );
}
