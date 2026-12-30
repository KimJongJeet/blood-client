import type { Metadata } from "next";
import { ShredStreamClient } from "@/components/shreds/ShredStreamClient";

export const metadata: Metadata = {
  title: "Shreds, Blood Client",
  description: "The pieces of every Solana block, the moment our node has them. One address, free to connect.",
};

export default function ShredsPage() {
  return (
    <main className="wrap pt-6 sm:pt-7">
      <ShredStreamClient />
    </main>
  );
}
