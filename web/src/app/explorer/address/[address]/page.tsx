import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { ExplorerAddressView } from "@/components/explorer/ExplorerAddressView";
import { short } from "@/lib/format";

const ADDRESS_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

export async function generateMetadata({
  params,
}: {
  params: Promise<{ address: string }>;
}): Promise<Metadata> {
  const { address } = await params;
  if (!ADDRESS_RE.test(address)) {
    return { title: "Address, Blood Client" };
  }
  return {
    title: `${short(address, 4)}, Blood Client`,
    description: "What it holds, what it traded, and who sent it its first SOL.",
  };
}

export default async function ExplorerAddressPage({
  params,
}: {
  params: Promise<{ address: string }>;
}) {
  const { address } = await params;
  if (!ADDRESS_RE.test(address)) notFound();
  return <ExplorerAddressView key={address} address={address} />;
}
