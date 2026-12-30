import type { Metadata } from "next";
import { VerifyRpcClient } from "@/components/verify-rpc/VerifyRpcClient";

export const metadata: Metadata = {
  title: "Try to Hack Our RPC | Blood Client",
  description:
    "Live trustless browser WebCrypto verifier and Evil RPC Tamper Lab for Blood Client proofs. Verify Solana block_id Merkle branches, leader Ed25519 FEC seals, and Tier-2 fraud-provable account attestations in under 3 ms.",
};

export default function VerifyRpcPage() {
  return (
    <main className="wrap pt-6 pb-16 sm:pt-7">
      <VerifyRpcClient />
    </main>
  );
}
