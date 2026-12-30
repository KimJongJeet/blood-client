import type { Metadata } from "next";
import { PhysicsClient } from "@/components/physics/PhysicsClient";

export const metadata: Metadata = {
  title: "Inside a block, Blood Client",
  description: "A real Solana block, piece by piece, as our node caught it, mended it and checked it.",
};

export default function PhysicsPage() {
  return (
    <main className="wrap pt-6 sm:pt-7">
      <PhysicsClient />
    </main>
  );
}
