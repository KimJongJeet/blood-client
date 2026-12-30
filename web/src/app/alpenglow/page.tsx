import type { Metadata } from "next";
import { AlpenglowClient } from "@/components/alpenglow/AlpenglowClient";

export const metadata: Metadata = {
  title: "Alpenglow Finality Pulse & Shadow-Rotor Radar | Blood Client",
  description:
    "Live Solana Alpenglow (SIMD-0326) BLS12-381 Votor certificate telemetry, Turbine Now vs. Rotor Tomorrow PS-P 32-of-64 relay radar with adversarial drop simulator, and SIMD-0223 BankHash Sealevel replay strip.",
};

export default function AlpenglowPage() {
  return (
    <main className="wrap pt-6 pb-16 sm:pt-7">
      <AlpenglowClient />
    </main>
  );
}
