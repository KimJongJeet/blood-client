import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { CoinPage } from "@/components/market/CoinPage";
import { firstLook } from "@/lib/first-look";

type Page = { params: Promise<{ mint: string }> };

/** The preview bots that `proxy.ts` knows get the card from there, and all the others from here. */
export async function generateMetadata({ params }: Page): Promise<Metadata> {
  const { mint } = await params;
  return { title: "Screener, Blood Client", openGraph: { images: [{ url: `/screener/${mint}/card.jpg`, width: 1200, height: 630 }] } };
}

export default async function At({ params }: Page) {
  const { mint } = await params;
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(mint)) notFound();
  // Nothing here waits for it: the page is there at once, and what it asks for first follows in the same answer.
  return <CoinPage key={mint} mint={mint} first={firstLook(mint)} />;
}
