import { passOnBank } from "@/lib/bank";

export const dynamic = "force-dynamic";

export const GET = () => passOnBank(5);
