import { readMarketPage } from "@/lib/node";
import { isTooMuch } from "@/lib/pace";
import { readRounds } from "@/lib/rounds-read";
import { ADDRESS, refuse } from "@/lib/rpc";

// What has become of the fees of a coin of the launchpad: every burn or every payment, as our own service has made it.

export const dynamic = "force-dynamic";
export const preferredRegion = ["fra1", "cdg1", "lhr1"];

/** Seconds that an answer is good for. Most coins have no wallet with us and never will have one. */
const [FRESH, NONE] = [3, 20];
const answer = (body: unknown, seconds: number) => Response.json(body, { headers: { "cache-control": `public, max-age=0, s-maxage=${seconds}, stale-while-revalidate=${seconds * 5}` } });

export async function GET(request: Request, { params }: RouteContext<"/api/launchpad/rounds/[mint]">) {
  if (isTooMuch(request, "rounds", 120)) return refuse("Too much at once. Wait a minute.", 429);
  const { mint } = await params;
  if (!ADDRESS.test(mint)) return refuse("This is no address.", 400);
  try {
    const { text } = await readMarketPage(`/pad/coin/${mint}`, FRESH);
    if (text === undefined) throw new Error("nobody answers");
    return text === null ? answer(null, NONE) : answer(readRounds(JSON.parse(text)), FRESH);
  } catch {
    return refuse("There is no answer right now. Try again.", 502);
  }
}
