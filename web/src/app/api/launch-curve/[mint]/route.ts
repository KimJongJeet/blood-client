import { PublicKey } from "@solana/web3.js";
import type { Get } from "@/lib/book";
import { readLaunchCurve } from "@/lib/launch-curves-read";
import { isTooMuch } from "@/lib/pace";
import { type Account, ADDRESS, bytesOf, refuse, rpc } from "@/lib/rpc";
import type { Find } from "@/lib/venue-read";

const get: Get = async (keys) => {
  const { value } = await rpc<{ value: (Account | null)[] }>("getMultipleAccounts", keys.map(String), { encoding: "base64", commitment: "confirmed" });
  return value.map((account) => account && { owner: account.owner, data: bytesOf(account) });
};

const find: Find = async (program, size, keys, from, to) => {
  const filters = [{ dataSize: size }, ...keys.map(([offset, key]) => ({ memcmp: { offset, bytes: key.toBase58() } }))];
  const { accounts } = await rpc<{ accounts: { pubkey: string; account: Account }[] }>("getProgramAccountsV2", program.toBase58(), {
    encoding: "base64",
    commitment: "confirmed",
    filters,
    dataSlice: { offset: from, length: to - from },
    limit: 1_000,
  });
  return accounts.map(({ pubkey, account }) => ({ address: new PublicKey(pubkey), data: bytesOf(account) }));
};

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
  try {
    const curve = await readLaunchCurve(key, find, get);
    return curve ? Response.json({ curve }, { headers: KEEP }) : Response.json({ error: "This is no LaunchLab or DBC curve." }, { status: 404, headers: KEEP });
  } catch {
    return refuse("There is no price right now. Try again.", 502);
  }
}
