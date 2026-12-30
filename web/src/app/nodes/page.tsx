import type { Metadata } from "next";
import { Nodes } from "@/components/Nodes";

export const metadata: Metadata = { title: "Nodes, Blood Client" };

export default function At() {
  return (
    <main className="wrap pt-6 sm:pt-7">
      <Nodes full />
    </main>
  );
}
