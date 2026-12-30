import type { Metadata } from "next";
import { RpcHeroArt } from "@/components/rpc/RpcHeroArt";
import { RpcWorkbench } from "@/components/rpc/RpcWorkbench";

export const metadata: Metadata = {
  title: "Blood RPC | Blood Client",
  description:
    "Solana JSON-RPC 2.0, direct QUIC leader write path, live Blood-first priority fees, Token DAS, and native WebSocket push straight from Blood Client.",
};

export default function RpcPage() {
  return (
    <main className="wrap pt-6 sm:pt-7">
      <RpcHeroArt />
      <div className="mt-5">
        <RpcWorkbench />
      </div>
    </main>
  );
}
