import type { Metadata } from "next";
import { PoolPage } from "@/components/pools/PoolPage";

export const metadata: Metadata = { title: "Pool, Blood Client" };

export default async function At({ params }: PageProps<"/pools/[address]">) {
  const { address } = await params;
  return <PoolPage key={address} address={address} />;
}
