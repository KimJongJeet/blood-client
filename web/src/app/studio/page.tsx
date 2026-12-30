import type { Metadata } from "next";
import { StudioClient } from "@/components/studio/StudioClient";

export const metadata: Metadata = {
  title: "Blood Studio | Blood Client",
  description:
    "Interactive 4-pane Blood 0.0.23 to Solana sBPF v3 browser compiler, 1-click compile-time exploit lab, Murmur3 syscall disassembler, and live Blood SVM runner.",
};

export default function StudioPage() {
  return (
    <main className="wrap pt-6 sm:pt-7">
      <StudioClient />
    </main>
  );
}
