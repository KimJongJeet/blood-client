import { PublicKey } from "@solana/web3.js";
import { readLaunchCurve } from "@/lib/launch-curves-read";
import { isTooMuch } from "@/lib/pace";
import { priceReads } from "@/lib/price-read";
import { ADDRESS, refuse } from "@/lib/rpc";

const KEEP = { "cache-control": "public, max-age=0, s-maxage=1, stale-while-revalidate=1" };

/** An active Raydium LaunchLab or Meteora DBC curve for a token mint, with everything needed to quote and swap. */
export async function GET(request: Request, { params }: { params: Promise<{ mint: string }> }) {
  if (isTooMuch(request, "launch-curve", 120)) return refuse("Too much at once. Wait a minute.", 429);
  const { mint } = await params;
  let key: PublicKey;
  try {
    if (!ADDRESS.test(mint)) throw 0;
    key = new PublicKey(mint);
  } catch {
    return refuse("This is no address.", 400);
  }

  const { get, find, origin } = priceReads();
  try {
    const curve = await readLaunchCurve(key, find, get);
    const headers = { ...KEEP, ...origin() };
    return curve
      ? Response.json({ curve }, { headers })
      : Response.json({ error: "This is no LaunchLab or DBC curve." }, { status: 404, headers });
  } catch {
    return refuse("There is no price right now. Try again.", 502);
  }
}
