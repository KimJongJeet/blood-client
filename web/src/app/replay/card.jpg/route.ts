import { readMarket } from "@/lib/node";
import { isTooMuch } from "@/lib/pace";
import { replayCard } from "@/lib/replay-card";
import { readRun } from "@/lib/rerun";
import { refuse } from "@/lib/rpc";

export const dynamic = "force-dynamic";
export const preferredRegion = ["fra1", "cdg1", "lhr1"];

const MOST_REQUESTS = 30;

/** The picture of a shared link to /replay. Without a count there is none, and `proxy.ts` hands out the one of all pages. */
export async function GET(request: Request) {
  if (isTooMuch(request, "replay-card", MOST_REQUESTS)) return refuse("Too much at once. Wait a minute.", 429);
  const said = await readMarket("/replay/state", 1);
  let run: ReturnType<typeof readRun> = null;
  try {
    run = readRun(said ? JSON.parse(said) : null);
  } catch {}
  if (!run?.inARow) return refuse("The replay cannot be read right now.", 503);
  return new Response(await replayCard(run.inARow), { headers: { "content-type": "image/jpeg", "cache-control": "public, max-age=60, s-maxage=60" } });
}
