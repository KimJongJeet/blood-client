import { passOn } from "@/lib/node";

export const dynamic = "force-dynamic";
export const preferredRegion = ["fra1", "cdg1", "lhr1"];

export const GET = () => passOn("/live", 1);
