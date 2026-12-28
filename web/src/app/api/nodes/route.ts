import { passOn } from "@/lib/node";

export const dynamic = "force-dynamic";

export const GET = () => passOn("/nodes", 10);
