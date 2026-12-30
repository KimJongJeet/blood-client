import type { Metadata } from "next";
import { Climb } from "@/components/road/Climb";

export const metadata: Metadata = {
  title: "Roadmap | Blood Client",
  description: "What Blood Client can do today, what is being built, and what comes after that.",
};

export default function At() {
  return (
    <main className="wrap pt-6 sm:pt-7">
      <Climb />
    </main>
  );
}
