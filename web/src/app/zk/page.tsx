import type { Metadata } from "next";
import { ZkClient } from "@/components/zk/ZkClient";

export const metadata: Metadata = { title: "ZK Compression, Blood Client" };

export default function At() {
  return (
    <main className="wrap pt-6 sm:pt-7">
      <ZkClient />
    </main>
  );
}
