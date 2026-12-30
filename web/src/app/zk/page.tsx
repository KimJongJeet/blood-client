import type { Metadata } from "next";
import { ZkClient } from "@/components/zk/ZkClient";

export const metadata: Metadata = {
  title: "ZK Compression Observatory — Pure-Blood BN254 Groth16 | Blood Client",
  description:
    "Zero-Photon, zero-Helius Light Protocol ZK-Compression observatory powered by Pure-Blood BN254 Groth16 128B proof verification and canonical V2 Poseidon state tree root auditing.",
};

export default function ZkPage() {
  return (
    <main className="wrap pt-6 pb-16 sm:pt-7">
      <ZkClient />
    </main>
  );
}
