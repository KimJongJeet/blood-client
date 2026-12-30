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
/** The last trades of a coin are those of so many seconds, and at least so many: a page that has the older ones ties them up with these. */
const [LAST_SECONDS, LAST_FEW] = [10, 3];

/** Validates and normalizes a `/market/...` path, returning the upstream node path and CDN cache lifetime in seconds. */
function target(segments: string[]): { path: string; seconds: number; last?: true } | null {
  const [what, a, b, c, d] = segments;
  if (!what) return null;
  if (what === "new" && segments.length === 1) return { path: "/market/new", seconds: 2 };
  if (what === "top" && segments.length === 2 && FRAMES.has(a)) return { path: `/market/top/${a}`, seconds: 3 };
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
  if (what === "trades" && segments.length === 3 && b === "last") return { path: `/market/trades/${a}`, seconds: 1, last: true };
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

/** Of a page of trades only the last ones. */
function lastOf(text: string): string {
  const page = JSON.parse(text) as { at: number; trades: [number, string, at: number][] };
  const older = page.trades.findIndex(([, , at]) => at < page.at - LAST_SECONDS);
  return JSON.stringify({ ...page, trades: page.trades.slice(0, older < 0 ? undefined : Math.max(older, LAST_FEW)) });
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
  return new Response(spec.last ? lastOf(body) : withLinks(body), {
    headers: {
      "content-type": "application/json",
      "cache-control": `public, max-age=0, s-maxage=${spec.seconds}, stale-while-revalidate=${spec.seconds * 5}, stale-if-error=${RESTART_SECONDS}`,
    },
  });
}
