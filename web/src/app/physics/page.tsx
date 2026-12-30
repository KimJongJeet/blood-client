import type { Metadata } from "next";
import { PhysicsClient } from "@/components/physics/PhysicsClient";

export const metadata: Metadata = {
  title: "Physics Observatory · Blood Client",
  description:
    "Live Firedancer-grade Solana mainnet shred matrix, GF(2^8) Reed-Solomon FEC reconstruction, 4-core parallel Ed25519 Verify Tiles, and BSHM v3 microsecond pipeline.",
};

export default function PhysicsPage() {
  return (
    <main className="mx-auto w-full max-w-[1440px] px-3.5 py-5 sm:px-5 sm:py-6">
      <PhysicsClient />
    </main>
  );
}
