import type { Metadata } from "next";
import { Page } from "@/components/Page";
import { Roadmap } from "@/components/Roadmap";

export const metadata: Metadata = {
  title: "Technical Roadmap | Blood Client",
  description:
    "Shipped production systems across Blood Client P2P networking, sBPF SVM, Level 3 NVMe state, Blood RPC, and Jito MEV Shield — plus the remaining path to Turbine and full consensus.",
};

export default function At() {
  return (
    <Page
      picture="roadmap"
      title="Technical Roadmap"
      lead="Shipped production systems across client, SVM, Level 3 NVMe state, RPC, and Jito MEV — plus the remaining path to full consensus."
    >
      <Roadmap full />
    </Page>
  );
}
