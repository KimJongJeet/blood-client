import type { Metadata } from "next";
import { Graveyard } from "@/components/Graveyard";

export const metadata: Metadata = { title: "Not found, Blood Client" };

export default function NotFound() {
  return <Graveyard />;
}
