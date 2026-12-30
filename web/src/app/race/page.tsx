import type { Metadata } from "next";
import { RaceClient } from "@/components/race/RaceClient";

export const metadata: Metadata = {
  title: "The race | Blood Client",
  description: "Our node against another: who hears of transactions first?",
};

export default function RacePage() {
  return (
    <main className="wrap pt-6 sm:pt-7">
      <RaceClient />
    </main>
  );
}
