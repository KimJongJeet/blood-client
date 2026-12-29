import { PublicKey } from "@solana/web3.js";
import { bloodReadQuoteAccounts } from "@/lib/blood-chain";
import { type BloodSource, mergeBloodSources } from "@/lib/blood-rpc";
import type { Get } from "@/lib/book";
import { isTooMuch } from "@/lib/pace";
import { readCoin } from "@/lib/pump-read";
import { ADDRESS, bytesOf, refuse } from "@/lib/rpc";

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

  const sources: BloodSource[] = [];
  let rpcCalls = 0;

  /** All accounts in one question, so that every number is of the same moment. */
  const get: Get = async (keys) => {
    if (keys.length === 0) return [];
    const res = await bloodReadQuoteAccounts(keys.map(String));
    sources.push(res.source);
    rpcCalls += res.rpcCalls;
    return res.value.map((account) => account && { owner: account.owner, data: bytesOf(account) });
  };

  try {
    const coin = await readCoin(key, get);
    const headers = {
      ...KEEP,
      "X-Blood-Source": sources.length ? mergeBloodSources(sources) : "blood-state",
      "X-Blood-Rpc-Calls": String(rpcCalls),
    };
    // A no is kept for as short as a price is: a coin that is being launched right now is there in a moment.
    return coin
      ? Response.json({ coin }, { headers })
      : Response.json({ error: "This is no coin of pump.fun." }, { status: 404, headers });
  } catch {
    return refuse("There is no price right now. Try again.", 502);
  }
}
