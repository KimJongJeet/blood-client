import type { Metadata } from "next";
import { TraceDebuggerClient } from "@/components/trace/TraceDebuggerClient";

export const metadata: Metadata = {
  title: "sBPF Time-Travel Debugger · Blood Client",
  description:
    "Zero-login Solana sBPF v0-v3 step-through debugger with physical shred arrival telemetry, deterministic CU flamegraph, CPI call tree, local ELF .symtab overlay, and byte-level account diffs.",
};

export default function TraceIndexPage() {
  return (
    <main className="mx-auto w-full max-w-[1440px] px-3.5 py-5 sm:px-5 sm:py-6">
      <TraceDebuggerClient />
    </main>
  );
}
