import type { Metadata } from "next";
import { Replay } from "@/components/Replay";

export const metadata: Metadata = { title: "Replay, Blood Client" };

export default function At() {
  return (
    <main className="wrap pt-6 sm:pt-7">
      <Replay />
    </main>
  );
}
