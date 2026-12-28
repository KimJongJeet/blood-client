import type { Metadata } from "next";
import { BloodBank } from "@/components/bank/BloodBank";
import { Page } from "@/components/Page";

export const metadata: Metadata = { title: "Blood bank, Blood Client" };

export default function At() {
  return (
    <Page picture="bank" title="Blood bank" lead="Every trade of our coin leaves a fee, and every fee buys the coin back.">
      <BloodBank />
    </Page>
  );
}
