import { readList } from "@/lib/list-server";
import type { Frame } from "@/lib/market";
import { isTooMuch } from "@/lib/pace";
import { refuse } from "@/lib/rpc";

export const dynamic = "force-dynamic";
export const preferredRegion = ["fra1", "cdg1", "lhr1"];

/** All of it lies in memory, and several people can share an address. */
const MOST_REQUESTS = 600;
const FRAMES: readonly Frame[] = ["5m", "1h", "6h", "24h"];

/** The coins of the screener: all of them, or what is new after the `next` of the last answer. `time` is the stretch of time that somebody looks at, and
 *  with `rows` he has just chosen it. With `faces` he gets the pictures of the new ones too. */
export async function GET(request: Request) {
  if (isTooMuch(request, "list", MOST_REQUESTS)) return refuse("Too much at once. Wait a minute.", 429);
  const { searchParams } = new URL(request.url);
  const page = await readList(searchParams.get("next"), FRAMES.find((frame) => frame === searchParams.get("time")) ?? "1h", searchParams.has("rows"), searchParams.has("faces"));
  if (!page) return refuse("The node cannot be reached right now.", 503);
  // The next question catches up with what is old in a whole one.
  return Response.json(page, { headers: { "cache-control": page.all ? "public, max-age=0, s-maxage=2, stale-while-revalidate=30, stale-if-error=600" : "public, max-age=0, s-maxage=1" } });
}
