import type { Metadata } from "next";
import { TraceClient } from "@/components/trace/TraceClient";

export const metadata: Metadata = {
  title: "Trace · Blood Client",
  description: "Paste a Solana transaction and watch it run again, one program after the other.",
};

export default function TracePage() {
  return (
    <main className="wrap pt-6 sm:pt-7">
      <TraceClient />
    </main>
  );
}
