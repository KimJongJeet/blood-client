import { isTooMuch } from "@/lib/pace";
import { ADDRESS, refuse, shared } from "@/lib/rpc";

/** The wide picture a coin was given at pump.fun, where it costs nothing. */
const pictureOf = (mint: string) => `https://images.pump.fun/coin-banner/${mint}?variant=800x267`;
/** No coin has this address. What stands there is what every coin without a banner gets. */
const NOBODY = "11111111111111111111111111111111";
/** How long that one is remembered, how long an answer is good for, and how long one that says there is none. */
const [HOUR_MS, GOOD, NONE] = [3_600_000, 3_600, 120];

let blank: { is: string; at: number } | null = null;

/** Tells one picture from another without loading it. */
async function look(mint: string): Promise<string> {
  const { ok, status, headers } = await fetch(pictureOf(mint), { method: "HEAD", cache: "no-store", signal: AbortSignal.timeout(6_000) });
  const [changed, long] = [headers.get("last-modified"), headers.get("content-length")];
  if (!ok || !changed || !long) throw new Error(`pump.fun's pictures say ${status}`);
  return `${changed} ${long}`;
}

export async function GET(request: Request, { params }: RouteContext<"/api/banner/[mint]">) {
  if (isTooMuch(request, "banner", 120)) return refuse("Too much at once. Wait a minute.", 429);
  const { mint } = await params;
  if (!ADDRESS.test(mint)) return refuse("This is no address.", 400);
  try {
    const [own] = await Promise.all([look(mint), blank && Date.now() - blank.at < HOUR_MS ? null : look(NOBODY).then((is) => (blank = { is, at: Date.now() }))]);
    return own === blank!.is ? shared(null, NONE) : shared(pictureOf(mint), GOOD);
  } catch {
    return refuse("pump.fun's pictures cannot be reached right now.", 503);
  }
}
