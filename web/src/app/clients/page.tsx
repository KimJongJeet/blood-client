import type { Metadata } from "next";
import { Count } from "@/components/Count";

export const metadata: Metadata = { title: "Blood count, Blood Client" };

export default function At() {
  return (
    <main className="wrap pt-6 sm:pt-7">
      <Count />
    </main>
  );
}
