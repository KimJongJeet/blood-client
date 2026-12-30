import type { Metadata } from "next";
import { Gate } from "@/components/verify-rpc/Gate";

export const metadata: Metadata = {
  title: "Check us | Blood Client",
  description: "Your browser checks the proof of what our server answers. Change the answer and see it refused.",
};

export default function VerifyRpcPage() {
  return (
    <main className="wrap pt-6 sm:pt-7">
      <Gate />
    </main>
  );
}
