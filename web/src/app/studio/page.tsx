import type { Metadata } from "next";
import { StudioClient } from "@/components/studio/StudioClient";

export const metadata: Metadata = {
  title: "Blood Studio | Blood Client",
  description: "Write a Solana program in Blood, build it and run it, right in the browser.",
};

export default function StudioPage() {
  return (
    <main className="wrap pt-6 sm:pt-7">
      <StudioClient />
    </main>
  );
}
