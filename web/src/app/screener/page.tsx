import type { Metadata } from "next";
import { Suspense } from "react";
import { Before, Screener } from "@/components/screener/Screener";

export const metadata: Metadata = { title: "Screener, Blood Client" };

export default function At() {
  return (
    <main className="mx-auto w-full max-w-[1760px] px-[clamp(14px,4.5vw,56px)] pt-4">
      {/* The address says which part of the table to show, and that is known in the browser only. */}
      <Suspense fallback={<Before />}>
        <Screener />
      </Suspense>
    </main>
  );
}
