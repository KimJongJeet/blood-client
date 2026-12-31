import { readMarket, readNode } from "@/lib/node";
import { isTooMuch } from "@/lib/pace";
import { Pairs, readChain, readRun, type Run } from "@/lib/rerun";
import { refuse } from "@/lib/rpc";

export const dynamic = "force-dynamic";
export const preferredRegion = ["fra1", "cdg1", "lhr1"];

const MOST_REQUESTS = 180;

const pairs = new Pairs();
/** The count of the last answer: a smaller one says that the run broke. */
let before = 0;

function parse(raw: string | null | undefined): unknown {
  try {
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

/** How many blocks in a row our engine has run with the chain's bank hash, and the last of them. Without an answer there is no number, not even an old one. */
export async function GET(request: Request) {
  if (isTooMuch(request, "replay-state", MOST_REQUESTS)) return refuse("Too much at once. Wait a minute.", 429);
  const said = readRun(parse(await readMarket("/replay/state", 1)));
  if (!said) return refuse("The replay cannot be read right now.", 503);
  if (said.inARow < before) pairs.forget();
  before = said.inARow;
  const { ours: _, ...run } = said;
  const last = run.last.length ? run.last : pairs.meet(said, readChain(parse(await readNode("/live", 1))));
  return Response.json({ ...run, last } satisfies Run, { headers: { "cache-control": "public, max-age=0, s-maxage=1" } });
}
