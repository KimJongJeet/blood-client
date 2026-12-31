import { PublicKey } from "@solana/web3.js";
import { after } from "next/server";
import { lastGood } from "@/lib/last-good";
import { isTooMuch } from "@/lib/pace";
import { poolsSeen, priceReads } from "@/lib/price-read";
import { ADDRESS, refuse } from "@/lib/rpc";
import { SOL_MINT, USDC_MINT } from "@/lib/token";
import type { Elsewhere } from "@/lib/quote";
import { readVenues, tradesAgainst } from "@/lib/venue-read";

/** What coins are paid with. */
const MONEY = [SOL_MINT, USDC_MINT];
/** Old after a second. The next one is asked for while this one still goes out, and whoever waits for a price asks again soon. */
const KEEP = { "cache-control": "public, max-age=0, s-maxage=1, stale-while-revalidate=10, stale-if-error=60" };
/** A first look at a pair is six questions to the chain. So much of that a visitor may ask for in a minute. */
const MOST = 90;

const answers = lastGood<Elsewhere & { from: Record<string, string> }>(({ venues, against }) => venues.length > 0 || against !== null);

/** The pools of Raydium, Meteora and Orca for two tokens. If there are none, it says what the coin of the two trades against. */
export async function GET(request: Request, { params }: RouteContext<"/api/venues/[one]/[other]">) {
  if (isTooMuch(request, "venues", MOST)) return refuse("Too much at once. Wait a minute.", 429);
  const names = Object.values(await params);
  let keys: PublicKey[];
  try {
    if (!names.every((name) => ADDRESS.test(name)) || names[0] === names[1]) throw 0;
    keys = names.map((name) => new PublicKey(name));
  } catch {
    return refuse("These are no two addresses.", 400);
  }

  const { get, find, held, origin, rest } = priceReads();
  // What takes longer than this answer is there for the next one who asks.
  after(rest);
  try {
    const { from, ...pair } = await answers(names.join("/"), async () => {
      const venues = await readVenues(keys[0], keys[1], find, get, poolsSeen, held);
      const coins = keys.filter((key) => !MONEY.includes(key.toBase58()));
      const against = venues.length || coins.length !== 1 ? null : await tradesAgainst(coins[0], find, get, poolsSeen, held);
      return { venues, against: against?.toBase58() ?? null, from: origin() };
    });
    return Response.json(pair, { headers: { ...KEEP, ...from } });
  } catch {
    return refuse("There is no price right now. Try again.", 502);
  }
}
