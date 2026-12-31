import { readHolders } from "@/lib/holders-server";
import { readPage } from "@/lib/market-page";
import { withLinks } from "@/lib/links-server";
import { RESTART_SECONDS } from "@/lib/node";
import { isTooMuch } from "@/lib/pace";
import { ADDRESS, refuse } from "@/lib/rpc";

export const dynamic = "force-dynamic";

const FRAMES = new Set(["1m", "5m", "1h", "6h", "24h"]);
const WIDES = new Set(["1", "15", "60", "300", "900", "3600", "14400", "86400"]);
const DIGITS = /^\d{1,12}$/;
const MOST_MINTS = 100;
const MOST_REQUESTS = 240;

/** Validates and normalizes a `/market/...` path, returning the upstream node path and CDN cache lifetime in seconds. */
function target(segments: string[]): { path: string; seconds: number; after?: number; most?: number } | null {
  const [what, a, b, c, d] = segments;
  if (!what) return null;
  if (what === "new" && segments.length === 1) return { path: "/market/new", seconds: 2 };
  if (what === "top" && segments.length === 2 && FRAMES.has(a)) return { path: `/market/top/${a}`, seconds: 3 };
  if (what === "top" && segments.length === 3 && FRAMES.has(a) && /^[1-9]\d?$/.test(b)) return { path: `/market/top/${a}`, seconds: 3, most: Number(b) };
  if (what === "of" && segments.length === 2) {
    const mints = [...new Set(a.split(",").filter((one) => ADDRESS.test(one)))].sort().slice(0, MOST_MINTS);
    return mints.length ? { path: `/market/of/${mints.join(",")}`, seconds: 2 } : null;
  }
  if (what === "find" && segments.length === 2) {
    const query = a.trim().slice(0, 60);
    if (!query || query === "." || query === ".." || /[/?#\\]/.test(query)) return null;
    return { path: `/market/find/${encodeURIComponent(query)}`, seconds: 5 };
  }
  if (!a || !ADDRESS.test(a)) return null;
  if (what === "holders" && segments.length === 2) return { path: `/market/holders/${a}`, seconds: 5 };
  if (what === "traders" && segments.length === 2) return { path: `/market/traders/${a}`, seconds: 10 };
  if (what === "about" && segments.length === 2) return { path: `/market/about/${a}`, seconds: 30 };
  if (what === "pools" && segments.length === 2) return { path: `/market/pools/${a}`, seconds: 5 };
  if (what === "maker" && segments.length === 2) return { path: `/market/maker/${a}`, seconds: 15 };
  if (what === "forensics" && segments.length === 2) return { path: `/market/forensics/${a}`, seconds: 5 };
  if (what === "trades" && (segments.length === 2 || (segments.length === 3 && DIGITS.test(b)))) {
    return { path: b ? `/market/trades/${a}/${b}` : `/market/trades/${a}`, seconds: 2 };
  }
  if (what === "trades" && segments.length === 4 && b === "after" && DIGITS.test(c)) return { path: `/market/trades/${a}`, seconds: 1, after: Number(c) };
  // A window that was opened before this was published asks like that every second.
  if (what === "trades" && segments.length === 3 && b === "last") return { path: `/market/trades/${a}`, seconds: 2 };
  if (what === "trader" && segments.length === 3 && ADDRESS.test(b)) {
    return { path: `/market/trader/${a}/${b}`, seconds: 5 };
  }
  if (what === "candles" && (segments.length === 4 || (segments.length === 5 && DIGITS.test(d)))) {
    if (!WIDES.has(b) || !DIGITS.test(c)) return null;
    const count = Math.min(Math.max(Number(c), 1), 1000);
    return { path: d ? `/market/candles/${a}/${b}/${count}/${d}` : `/market/candles/${a}/${b}/${count}`, seconds: 2 };
  }
  return null;
}

/** Of a page of trades those after this one, and that one as well: whoever has it sees that none is missing in between. If it is not there,
 *  the whole page may help. */
function since(text: string, id: number): string {
  const page = JSON.parse(text) as { trades: [id: number][] };
  const place = page.trades.findIndex(([one]) => one <= id);
  return place < 0 ? text : JSON.stringify({ ...page, trades: page.trades.slice(0, place + 1) });
}

/** Of a page of rows so many. */
function first(text: string, most: number): string {
  const page = JSON.parse(text) as { rows: unknown[] };
  return JSON.stringify({ ...page, rows: page.rows.slice(0, most) });
}

/** Passes validated market queries to our own node's Blood price engine. Never exposes internal state. */
export async function GET(request: Request, { params }: RouteContext<"/api/market/[...path]">) {
  if (isTooMuch(request, "market", MOST_REQUESTS)) return refuse("Too much at once. Wait a minute.", 429);
  const { path: segments } = await params;
  const spec = target(segments);
  if (!spec) return refuse("Unknown market page.", 400);
  const holders = segments[0] === "holders";
  const body = holders ? await readHolders(segments[1], spec.seconds) : await readPage(spec.path, spec.seconds, true);
  // With a 503 the engine is away, and a browser leaves it alone for a while. The holders come from elsewhere, too.
  if (body === undefined) return refuse("This cannot be read right now.", holders ? 502 : 503);
  if (body === null) {
    return new Response("null", {
      status: 404,
      headers: { "content-type": "application/json", "cache-control": "public, max-age=0, s-maxage=3" },
    });
  }
  const { seconds, after, most } = spec;
  return new Response(after === undefined ? withLinks(most ? first(body, most) : body) : since(body, after), {
    headers: {
      "content-type": "application/json",
      // Who asks what came after something has no use for an old answer.
      "cache-control": `public, max-age=0, s-maxage=${seconds}${after === undefined ? `, stale-while-revalidate=${seconds * 5}` : ""}, stale-if-error=${RESTART_SECONDS}`,
    },
  });
}
