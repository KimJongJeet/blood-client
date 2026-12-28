import type { Metadata } from "next";
import { Page } from "@/components/Page";
import { Pools } from "@/components/pools/Pools";

export const metadata: Metadata = { title: "Pools, Blood Client" };

export default function At() {
  return (
    <Page picture="pools" title="Pools" lead="Two tokens in two vaults, held by a program written in Blood. Whoever fills a pool earns from every swap through it.">
      <Pools />
    </Page>
  );
}
