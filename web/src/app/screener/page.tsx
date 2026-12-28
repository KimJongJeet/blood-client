import type { Metadata } from "next";
import { Suspense } from "react";
import { Before, Screener } from "@/components/screener/Screener";

export const metadata: Metadata = { title: "Screener, Blood Client" };

export default function At() {
  return (
    <main className="mx-auto w-full max-w-[1600px] px-3.5 pt-3.5 sm:px-5">
      {/* The address says which part of the table to show, and that is known in the browser only. */}
      <Suspense fallback={<Before />}>
        <Screener />
      </Suspense>
    </main>
  );
}
