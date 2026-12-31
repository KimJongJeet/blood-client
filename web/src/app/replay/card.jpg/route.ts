import { readMarket } from "@/lib/node";
import { isTooMuch } from "@/lib/pace";
import { replayCard } from "@/lib/replay-card";
import { readRun } from "@/lib/rerun";
import { pictureOfTheSite } from "@/lib/site-picture";

export const dynamic = "force-dynamic";
export const preferredRegion = ["fra1", "cdg1", "lhr1"];

const MOST_REQUESTS = 30;

/** The picture of a shared link to /replay. Without a count it is the one of all pages: whoever comes for it has already been told this address. */
export async function GET(request: Request) {
  let run: ReturnType<typeof readRun> = null;
  if (!isTooMuch(request, "replay-card", MOST_REQUESTS)) {
    const said = await readMarket("/replay/state", 1);
    try {
      run = readRun(said ? JSON.parse(said) : null);
    } catch {}
  }
  if (run?.inARow) return new Response(await replayCard(run.inARow), { headers: { "content-type": "image/jpeg", "cache-control": "public, max-age=60, s-maxage=60" } });
  const headers = { "cache-control": "no-store" };
  const picture = await pictureOfTheSite();
  if (!picture) return new Response(null, { status: 307, headers: { ...headers, location: "/og.jpg" } });
  return new Response(picture, { headers: { ...headers, "content-type": "image/jpeg" } });
}
