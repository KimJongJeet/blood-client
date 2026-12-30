import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { TraceDebuggerClient } from "@/components/trace/TraceDebuggerClient";
import { short } from "@/lib/format";

const SIGNATURE_RE = /^[1-9A-HJ-NP-Za-km-z]{64,90}$/;

export async function generateMetadata({
  params,
}: {
  params: Promise<{ sig: string }>;
}): Promise<Metadata> {
  const { sig } = await params;
  if (!SIGNATURE_RE.test(sig)) {
    return { title: "sBPF Debugger · Blood Client" };
  }
  return {
    title: `Trace ${short(sig, 6)} · sBPF Debugger, Blood Client`,
    description: `Step-through sBPF v0-v3 register and opcode trace, CU flamegraph, physical shred arrival telemetry, and byte-level account diffs for ${sig}.`,
  };
}

export default async function TraceSignaturePage({
  params,
}: {
  params: Promise<{ sig: string }>;
}) {
  const { sig } = await params;
  if (!SIGNATURE_RE.test(sig)) notFound();

  return (
    <main className="mx-auto w-full max-w-[1440px] px-3.5 py-5 sm:px-5 sm:py-6">
      <TraceDebuggerClient key={sig} initialSig={sig} />
    </main>
  );
}
