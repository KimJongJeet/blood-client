import { PROGRAM } from "@/lib/amm";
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

/** A blockhash for the next transaction. It is good for half a minute only, so nobody keeps this answer. */
export async function GET() {
  try {
    rent ??= readRent();
    const [{ value }, held, open] = await Promise.all([rpc<{ value: { blockhash: string } }>("getLatestBlockhash", { commitment: "confirmed" }), rent, programIsThere()]);
    return fresh({ blockhash: value.blockhash, rent: held, open });
  } catch {
    rent = null;
    return refuse("The chain does not answer right now.", 502);
  }
}
