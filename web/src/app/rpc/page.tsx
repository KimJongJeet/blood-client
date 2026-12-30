import type { Metadata } from "next";
import { RpcWorkbench } from "@/components/rpc/RpcWorkbench";

export const metadata: Metadata = {
  title: "Blood RPC | Blood Client",
  description: "Free Solana RPC, straight from our own node. No key.",
};

export default function RpcPage() {
  return (
    <main className="wrap pt-6 sm:pt-7">
      <RpcWorkbench />
    </main>
  );
}
