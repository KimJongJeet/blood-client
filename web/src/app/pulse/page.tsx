import type { Metadata } from "next";
import { Pulse } from "@/components/Pulse";

export const metadata: Metadata = { title: "Pulse, Blood Client" };

export default function At() {
  return <Pulse />;
}
