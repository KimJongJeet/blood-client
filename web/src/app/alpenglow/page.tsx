import type { Metadata } from "next";
import { AlpenglowClient } from "@/components/alpenglow/AlpenglowClient";

export const metadata: Metadata = {
  title: "Alpenglow, Blood Client",
  description: "A block goes out in 64 pieces, and any 32 of them are enough. Put out the fires and see it come home.",
};

export default function AlpenglowPage() {
  return (
    <main className="wrap pt-6 sm:pt-7">
      <AlpenglowClient />
    </main>
  );
}
