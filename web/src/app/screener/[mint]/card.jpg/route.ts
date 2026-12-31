import { after } from "next/server";
import { cardOf, type Drawn } from "@/lib/coin-card-server";
import { mainOf } from "@/lib/hosts";
import { isTooMuch } from "@/lib/pace";
import { inTime } from "@/lib/patience";
import { ADDRESS } from "@/lib/rpc";
import { pictureOfTheSite } from "@/lib/site-picture";

export const dynamic = "force-dynamic";

/** An app that shows a link gives up after some seconds, and most cards are here long before. */
const ANSWER_MS = 3_000;
/** So often one address may ask in a minute. The bot of a chat app comes for everybody who uses that app. */
const MOST = 60;

/** What the link of a coin shows: its card, or the picture of the site if there is none. It is never an error. */
export async function GET(request: Request, { params }: { params: Promise<{ mint: string }> }) {
  const { mint } = await params;
  const { host, origin } = new URL(request.url);
  let drawn: Drawn = { bytes: null, seconds: 60 };
  if (isTooMuch(request, "coin-card", MOST)) drawn.seconds = 0;
  else if (ADDRESS.test(mint)) {
    const card = cardOf(mint, host.includes("localhost") ? origin : mainOf(host));
    // One that takes longer than this answer is there for the next who asks.
    after(() => card);
    drawn = await inTime(card, ANSWER_MS, { bytes: null, seconds: 2 });
  }
  const headers = { "cache-control": drawn.seconds ? `public, max-age=0, s-maxage=${drawn.seconds}` : "no-store" };
  const bytes = drawn.bytes ?? (await pictureOfTheSite());
  if (!bytes) return new Response(null, { status: 307, headers: { ...headers, location: "/og.jpg" } });
  return new Response(bytes, { headers: { ...headers, "content-type": "image/jpeg" } });
}
