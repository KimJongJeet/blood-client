import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { CoinPage } from "@/components/market/CoinPage";

export const metadata: Metadata = { title: "Screener, Blood Client" };

export default async function At({ params }: { params: Promise<{ mint: string }> }) {
  const { mint } = await params;
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(mint)) notFound();
  return <CoinPage key={mint} mint={mint} />;
}
