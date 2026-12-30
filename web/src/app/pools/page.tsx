import type { Metadata } from "next";
import { Pools } from "@/components/pools/Pools";

export const metadata: Metadata = { title: "Pools, Blood Client" };

export default function At() {
  return (
    <main>
      <Pools />
    </main>
  );
}
