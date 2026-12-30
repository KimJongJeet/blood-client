import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { TraceClient } from "@/components/trace/TraceClient";
import { isSignature } from "@/components/trace/seek";
import { short } from "@/lib/format";

type Props = { params: Promise<{ sig: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { sig } = await params;
  if (!isSignature(sig)) return { title: "Trace · Blood Client" };
  return { title: `Trace ${short(sig)} · Blood Client`, description: "Watch this Solana transaction run again, one program after the other." };
}

export default async function TraceSignaturePage({ params }: Props) {
  const { sig } = await params;
  if (!isSignature(sig)) notFound();
  return (
    <main className="wrap pt-6 sm:pt-7">
      <TraceClient key={sig} sig={sig} />
    </main>
  );
}
