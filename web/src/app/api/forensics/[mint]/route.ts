import { readPicture } from "@/lib/forensics/server";
import { isTooMuch } from "@/lib/pace";
import { ADDRESS, refuse } from "@/lib/rpc";

export const dynamic = "force-dynamic";

/** Nobody sees more digits than these, and without the others the answer is a third smaller. */
const short = (_: string, value: unknown) => (typeof value === "number" && !Number.isInteger(value) ? Number(value.toPrecision(7)) : value);

/** Who bought a coin together, who passed it on, and what they have now. */
export async function GET(request: Request, { params }: RouteContext<"/api/forensics/[mint]">) {
  if (isTooMuch(request, "forensics", 60)) return refuse("Too much at once. Wait a minute.", 429);
  const { mint } = await params;
  if (!ADDRESS.test(mint)) return refuse("This is no address.", 400);
  const picture = await readPicture(mint);
  if (picture === undefined) return refuse("This cannot be read right now.", 503);
  if (picture === null) return refuse("Nobody knows this coin.", 404);
  return new Response(JSON.stringify(picture, short), { headers: { "content-type": "application/json", "cache-control": "public, max-age=0, s-maxage=8, stale-while-revalidate=40, stale-if-error=600" } });
}
