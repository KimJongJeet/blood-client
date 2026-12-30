import type { Metadata } from "next";
import { ShredStreamClient } from "@/components/shreds/ShredStreamClient";

export const metadata: Metadata = {
  title: "Blood ShredStream | Blood Client",
  description:
    "Drop-in post-Jito-sunset ShredStream workbench at shreds.bloodclient.app:443. GF(2^8) 32+32 Reed-Solomon FEC recovery, gRPC SubscribeEntries, and server-side x-blood-program-filter.",
};

export default function ShredsPage() {
  return (
    <main className="wrap pt-6 sm:pt-7">
      <ShredStreamClient />
    </main>
  );
}
