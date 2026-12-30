import { isTooMuch } from "@/lib/pace";
import { ADDRESS, refuse, shared } from "@/lib/rpc";

/**
 * Coin banners are never fetched from external third-party CDNs.
 * Returns null cleanly so the UI hides the banner section when no local banner exists.
 */
export async function GET(request: Request, { params }: RouteContext<"/api/banner/[mint]">) {
  if (isTooMuch(request, "banner", 120)) return refuse("Too much at once. Wait a minute.", 429);
  const { mint } = await params;
  if (!ADDRESS.test(mint)) return refuse("This is no address.", 400);
  return shared(null, 300);
}
