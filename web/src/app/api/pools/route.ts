import { isTooMuch } from "@/lib/pace";
import { allPools } from "@/lib/pool-list";
import { refuse, shared } from "@/lib/rpc";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  if (isTooMuch(request, "pools", 120)) return refuse("Too much at once. Wait a minute.", 429);
  try {
    return shared({ pools: await allPools() }, 5);
  } catch {
    return refuse("The pools cannot be read right now.", 502);
  }
}
