import { allPools } from "@/lib/pool-list";
import { refuse, shared } from "@/lib/rpc";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    return shared({ pools: await allPools() }, 5);
  } catch {
    return refuse("The pools cannot be read right now.", 502);
  }
}
