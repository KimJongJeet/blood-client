import type { Metadata } from "next";
import { Pools } from "@/components/pools/Pools";

export const metadata: Metadata = { title: "Pools, Blood Client" };

export default function At() {
  return (
    <main className="wrap pt-6 sm:pt-7">
      <Pools />
    </main>
  );
}
