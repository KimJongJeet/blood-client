import { PublicKey } from "@solana/web3.js";
import type { Get } from "@/lib/book";
import { isTooMuch } from "@/lib/pace";
import { type Account, ADDRESS, bytesOf, refuse, rpc } from "@/lib/rpc";
import { SOL_MINT, USDC_MINT } from "@/lib/token";
import { type Find, readVenues, tradesAgainst } from "@/lib/venue-read";

const get: Get = async (keys) => {
  const { value } = await rpc<{ value: (Account | null)[] }>("getMultipleAccounts", keys.map(String), { encoding: "base64", commitment: "confirmed" });
  return value.map((account) => account && { owner: account.owner, data: bytesOf(account) });
};

const find: Find = async (program, size, keys, from, to) => {
  const filters = [{ dataSize: size }, ...keys.map(([offset, key]) => ({ memcmp: { offset, bytes: key.toBase58() } }))];
  const { accounts } = await rpc<{ accounts: { pubkey: string; account: Account }[] }>("getProgramAccountsV2", program.toBase58(), { encoding: "base64", commitment: "confirmed", filters, dataSlice: { offset: from, length: to - from }, limit: 1_000 });
  return accounts.map(({ pubkey, account }) => ({ address: new PublicKey(pubkey), data: bytesOf(account) }));
};

/** What coins are paid with. */
const MONEY = [SOL_MINT, USDC_MINT];
/** As with a price on pump.fun: old after a second, and the next one is asked for while this one still goes out. */
const KEEP = { "cache-control": "public, max-age=0, s-maxage=1, stale-while-revalidate=1" };
/** A first look at a pair is six questions to the chain. So much of that a visitor may ask for in a minute. */
const MOST = 90;

/** The pools of Raydium and Meteora for two tokens. If there are none, it says what the coin of the two trades against. */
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
  try {
    const venues = await readVenues(keys[0], keys[1], find, get);
    const coins = keys.filter((key) => !MONEY.includes(key.toBase58()));
    const against = venues.length || coins.length !== 1 ? null : await tradesAgainst(coins[0], find, get);
    return Response.json({ venues, against: against?.toBase58() ?? null }, { headers: KEEP });
  } catch {
    return refuse("There is no price right now. Try again.", 502);
  }
}
