import { PublicKey } from "@solana/web3.js";
import { isTooMuch } from "@/lib/pace";
import { Unfit } from "@/lib/pad/pair-read";
import { pairOf } from "@/lib/pad/pairs-server";
import { ADDRESS, refuse } from "@/lib/rpc";

// One pair: what the form shows of it, and everything that a browser needs to make a coin with it.

export const dynamic = "force-dynamic";
export const preferredRegion = ["fra1", "cdg1", "lhr1"];

/** As the price of a coin. */
const KEEP = { "cache-control": "public, max-age=0, s-maxage=1, stale-while-revalidate=1" };

export async function GET(request: Request, { params }: RouteContext<"/api/launchpad/pairs/[mint]">) {
  if (isTooMuch(request, "pair", 120)) return refuse("Too much at once. Wait a minute.", 429);
  const { mint } = await params;
  try {
    if (!ADDRESS.test(mint)) throw 0;
    new PublicKey(mint);
  } catch {
    return refuse("This is no address.", 400);
  }
  try {
    return Response.json(await pairOf(mint), { headers: KEEP });
  } catch (error) {
    if (error instanceof Unfit) return refuse(error.message, 404);
    return refuse("There is no answer right now. Try again.", 502);
  }
}
