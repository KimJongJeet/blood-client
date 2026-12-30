import type { Metadata } from "next";
import { BloodBank } from "@/components/bank/BloodBank";

export const metadata: Metadata = { title: "Blood bank, Blood Client" };

export default function At() {
  return (
    <main className="wrap pt-6 sm:pt-7">
      <BloodBank />
    </main>
  );
}
