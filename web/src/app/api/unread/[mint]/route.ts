import { isTooMuch } from "@/lib/pace";
import { ADDRESS, refuse } from "@/lib/rpc";
import { readUnread } from "@/lib/unread/server";

export const dynamic = "force-dynamic";

/** What a coin costs in the pools that the engine does not read, and what lies in them. Null if it has none. */
export async function GET(request: Request, { params }: RouteContext<"/api/unread/[mint]">) {
  if (isTooMuch(request, "unread", 60)) return refuse("Too much at once. Wait a minute.", 429);
  const { mint } = await params;
  if (!ADDRESS.test(mint)) return refuse("This is no address.", 400);
  const unread = await readUnread(mint).catch(() => undefined);
  if (unread === undefined) return refuse("This cannot be read right now.", 502);
  return Response.json(unread, { headers: { "cache-control": `public, max-age=0, s-maxage=${unread ? 2 : 60}, stale-while-revalidate=10` } });
}
