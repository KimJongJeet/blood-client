import { PublicKey } from "@solana/web3.js";
import type { Get } from "@/lib/book";
import { isTooMuch } from "@/lib/pace";
import { readCoin } from "@/lib/pump-read";
import { type Account, ADDRESS, bytesOf, refuse, rpc } from "@/lib/rpc";

/** All accounts in one question, so that every number is of the same moment. */
const get: Get = async (keys) => {
  const { value } = await rpc<{ value: (Account | null)[] }>("getMultipleAccounts", keys.map(String), { encoding: "base64", commitment: "confirmed" });
  return value.map((account) => account && { owner: account.owner, data: bytesOf(account) });
};

/** A price is old after a second. Whoever comes in the next one still gets this answer, while the CDN asks for a new one. */
const KEEP = { "cache-control": "public, max-age=0, s-maxage=1, stale-while-revalidate=1" };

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
  try {
    const coin = await readCoin(key, get);
    // A no is kept for as short as a price is: a coin that is being launched right now is there in a moment.
    return coin ? Response.json({ coin }, { headers: KEEP }) : Response.json({ error: "This is no coin of pump.fun." }, { status: 404, headers: KEEP });
  } catch {
    return refuse("There is no price right now. Try again.", 502);
  }
}
