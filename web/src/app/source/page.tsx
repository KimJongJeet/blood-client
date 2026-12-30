import type { Metadata } from "next";
import { Source } from "@/components/Source";

export const metadata: Metadata = { title: "The source, Blood Client" };

export default function At() {
  return <Source />;
}
