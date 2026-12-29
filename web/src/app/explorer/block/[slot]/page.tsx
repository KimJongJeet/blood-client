import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { ExplorerBlockView } from "@/components/explorer/ExplorerBlockView";
import { count } from "@/lib/format";

const SLOT_RE = /^\d{1,12}$/;

function parseSlot(raw: string): number | null {
  if (!SLOT_RE.test(raw)) return null;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 0) return null;
  return n;
}

export async function generateMetadata({
  params,
}: {
  params: Promise<{ slot: string }>;
}): Promise<Metadata> {
  const { slot: raw } = await params;
  const slot = parseSlot(raw);
  if (slot === null) {
    return { title: "Block · Explorer, Blood Client" };
  }
  return {
    title: `Block #${count(slot)} · Explorer, Blood Client`,
    description: `Verified Solana block #${count(slot)} telemetry, Blood sBPF replay speed, coin swaps, SOL fundings, and caught anti-masking spoofs on Blood Explorer.`,
  };
}

export default async function ExplorerBlockPage({
  params,
}: {
  params: Promise<{ slot: string }>;
}) {
  const { slot: raw } = await params;
  const slot = parseSlot(raw);
  if (slot === null) notFound();
  return <ExplorerBlockView key={slot} slot={slot} />;
}
