import { isTooMuch } from "@/lib/pace";
import { ADDRESS, refuse, shared } from "@/lib/rpc";
import { facts } from "@/lib/token-facts";

export async function GET(request: Request, { params }: RouteContext<"/api/tokens/[mint]">) {
  if (isTooMuch(request, "token", 90)) return refuse("Too much at once. Wait a minute.", 429);
  const { mint } = await params;
  if (!ADDRESS.test(mint)) return refuse("This is no address.", 400);
  try {
    const token = (await facts([mint])).get(mint);
    if (token) return shared({ token }, 15);
    // Kept for a moment too: made-up addresses should not cost a question each.
    return Response.json({ error: "There is no token at this address." }, { status: 404, headers: { "cache-control": "public, max-age=0, s-maxage=15" } });
  } catch {
    return refuse("The token cannot be read right now.", 502);
  }
}
