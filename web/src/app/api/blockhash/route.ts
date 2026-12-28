import { PROGRAM } from "@/lib/amm";
import { hashFromNode } from "@/lib/courier";
import { isTooMuch } from "@/lib/pace";
import { fresh, refuse, rpc } from "@/lib/rpc";

export const dynamic = "force-dynamic";

/** What the two accounts of a new pool have to hold to stay. It does not change, so it is asked for once. */
let rent: Promise<{ pool: number; mint: number }> | null = null;

async function readRent() {
  const [pool, mint] = await Promise.all([216, 82].map((size) => rpc<number>("getMinimumBalanceForRentExemption", size)));
  return { pool, mint };
}

/** Once the program is there it stays. Until then it is looked for this often. */
const LOOK_MS = 15_000;
let program: { at: number; there: Promise<boolean> } | null = null;

async function programIsThere() {
  if (!program || (Date.now() - program.at > LOOK_MS && !(await program.there))) {
    const there = rpc<{ value: { executable: boolean } | null }>("getAccountInfo", PROGRAM.toBase58(), { encoding: "base64", dataSlice: { offset: 0, length: 0 }, commitment: "confirmed" });
    program = { at: Date.now(), there: there.then(({ value }) => value?.executable === true) };
    program.there.catch(() => (program = null));
  }
  return program.there;
}

async function forPools() {
  rent ??= readRent();
  rent.catch(() => (rent = null));
  const [held, open] = await Promise.all([rent, programIsThere()]);
  return { rent: held, open };
}

/** The RPC server's own, for when our node does not follow the chain. */
const hashFromRpc = async () => (await rpc<{ value: { blockhash: string } }>("getLatestBlockhash", { commitment: "confirmed" })).value.blockhash;

/**
 * A blockhash for the next transaction, out of a block that our node read. It is good for half a minute only, so nobody
 * keeps this answer. With `?pools` comes what a transaction for our pools has to know besides.
 */
export async function GET(request: Request) {
  if (isTooMuch(request, "blockhash", 120)) return refuse("Too much at once. Wait a minute.", 429);
  const pools = new URL(request.url).searchParams.has("pools");
  try {
    const [blockhash, more] = await Promise.all([hashFromNode().then((hash) => hash ?? hashFromRpc()), pools ? forPools() : null]);
    return fresh({ blockhash, ...more });
  } catch {
    return refuse("The chain does not answer right now.", 502);
  }
}
