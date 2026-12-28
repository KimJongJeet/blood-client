import { isTooMuch } from "@/lib/pace";
import { onePool } from "@/lib/pool-list";
import { ADDRESS, refuse, shared } from "@/lib/rpc";

export async function GET(request: Request, { params }: RouteContext<"/api/pools/[address]">) {
  if (isTooMuch(request, "pool", 120)) return refuse("Too much at once. Wait a minute.", 429);
  const { address } = await params;
  if (!ADDRESS.test(address)) return refuse("This is no address.", 400);
  try {
    const pool = await onePool(address);
    return pool ? shared({ pool }, 1) : refuse("There is no pool at this address.", 404);
  } catch {
    return refuse("The pool cannot be read right now.", 502);
  }
}
