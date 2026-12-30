import type { Metadata } from "next";
import { Launchpad } from "@/components/launchpad/Launchpad";

export const metadata: Metadata = { title: "Launchpad, Blood Client" };

export default function At() {
  return (
    <main>
      <Launchpad />
    </main>
  );
}
