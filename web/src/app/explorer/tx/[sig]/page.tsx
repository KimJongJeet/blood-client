import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { ExplorerTxView } from "@/components/explorer/ExplorerTxView";
import { short } from "@/lib/format";

const SIGNATURE_RE = /^[1-9A-HJ-NP-Za-km-z]{80,90}$/;

export async function generateMetadata({
  params,
}: {
  params: Promise<{ sig: string }>;
}): Promise<Metadata> {
  const { sig } = await params;
  if (!SIGNATURE_RE.test(sig)) {
    return { title: "Transaction, Blood Client" };
  }
  return {
    title: `Transaction ${short(sig, 4)}, Blood Client`,
    description: "From whom to whom it went, how much it was, and what it did.",
  };
}

export default async function ExplorerTxPage({
  params,
}: {
  params: Promise<{ sig: string }>;
}) {
  const { sig } = await params;
  if (!SIGNATURE_RE.test(sig)) notFound();
  return <ExplorerTxView key={sig} sig={sig} />;
}
