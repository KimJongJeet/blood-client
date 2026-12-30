import type { Metadata } from "next";
import { RackView } from "@/components/RackView";
import { ReplayStrip } from "@/components/Replay";
import { Turns } from "@/components/Turns";
import { Magnifier } from "@/components/verify/Magnifier";

export const metadata: Metadata = { title: "Verify, Blood Client" };

export default function At() {
  return (
    <main className="wrap pt-6 sm:pt-7">
      <Magnifier />
      <section aria-label="Every slot" className="card mt-5 overflow-hidden bg-[linear-gradient(180deg,rgba(150,12,24,0.24),transparent_58%)] pt-8"><RackView /></section>
      <ReplayStrip className="mt-5" />
      <section aria-label="Last verified" className="card mt-5 overflow-hidden"><Turns shown={7} /></section>
    </main>
  );
}
