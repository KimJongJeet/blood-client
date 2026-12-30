import { lastGood } from "@/lib/last-good";
import { isTooMuch } from "@/lib/pace";
import { pairs } from "@/lib/pad/pairs-server";
import type { PairTerms } from "@/lib/pad/terms";
import { refuse } from "@/lib/rpc";

// What a new coin can be paired with, ours first, then SOL, USDC and all that stands on pump.fun's list.

export const dynamic = "force-dynamic";
export const preferredRegion = ["fra1", "cdg1", "lhr1"];

const HOUR_MS = 3_600_000;
/** No money hangs on these numbers: whoever launches asks for his pair once more. So the last list stands for long. */
const stands = lastGood<PairTerms[]>((all) => all.length > 0, HOUR_MS);

export async function GET(request: Request) {
  if (isTooMuch(request, "pairs", 60)) return refuse("Too much at once. Wait a minute.", 429);
  try {
    return Response.json({ pairs: await stands("", pairs) }, { headers: { "cache-control": "public, max-age=0, s-maxage=30, stale-while-revalidate=600, stale-if-error=3600" } });
  } catch {
    return refuse("There is no answer right now. Try again.", 503);
  }
}
