import { PublicKey } from "@solana/web3.js";
import { lastGood } from "@/lib/last-good";
import { isTooMuch } from "@/lib/pace";
import { priceReads } from "@/lib/price-read";
import type { PumpCoin } from "@/lib/pump";
import { onRungs, readCoin } from "@/lib/pump-read";
import { ADDRESS, refuse } from "@/lib/rpc";

/** A price is old after a second. Whoever comes in the next one still gets this answer, while the CDN asks for a new one. */
const KEEP = { "cache-control": "public, max-age=0, s-maxage=1, stale-while-revalidate=1, stale-if-error=60" };

const answers = lastGood<{ coin: PumpCoin | null; from: Record<string, string> }>(({ coin }) => coin !== null);

/** A coin of pump.fun, with everything that a browser needs to work out what a swap of it brings, and to build it. */
export async function GET(request: Request, { params }: RouteContext<"/api/curve/[mint]">) {
  if (isTooMuch(request, "curve", 120)) return refuse("Too much at once. Wait a minute.", 429);
  const { mint } = await params;
  let key: PublicKey;
  try {
    if (!ADDRESS.test(mint)) throw 0;
    key = new PublicKey(mint);
  } catch {
    return refuse("This is no address.", 400);
  }

  const { get, origin } = priceReads();
  try {
    const { coin, from } = await answers(mint, async () => {
      const coin = await readCoin(key, get);
      // Without those below it, it can still be swapped for what it is paired with.
      return { coin: coin && (await onRungs(coin, get).catch(() => coin)), from: origin() };
    });
    const headers = { ...KEEP, ...from };
    // A no is kept for as short as a price is: a coin that is being launched right now is there in a moment.
    return coin
      ? Response.json({ coin }, { headers })
      : Response.json({ error: "This is no coin of pump.fun." }, { status: 404, headers });
  } catch {
    return refuse("There is no price right now. Try again.", 502);
  }
}
