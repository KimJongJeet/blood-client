import { type NextRequest, NextResponse } from "next/server";
import { isScreener, mainOf } from "@/lib/hosts";

// Social preview bots receive lightweight per-route OpenGraph + Twitter summary_large_image tags
// pointing at our dynamic 1200x630 `opengraph-image` routes so links on X/Telegram/Discord render crisp cards.
const PREVIEW_BOTS =
  /TelegramBot|Twitterbot|Discordbot|facebookexternalhit|Facebot|Slackbot|WhatsApp|LinkedInBot|SkypeUriPreview|Pinterest|redditbot|Embedly|Iframely|vkShare|Mastodon|Bluesky/i;

/** A coin's address. */
const COIN = /^\/[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const SCREENER_MINT = /^\/screener\/([1-9A-HJ-NP-Za-km-z]{32,44})\/?$/;
const EXPLORER_ADDR = /^\/explorer\/address\/([1-9A-HJ-NP-Za-km-z]{32,44})\/?$/;
const OG_IMAGE_ROUTE = /\/(opengraph-image|twitter-image)$/;
const WIDTH = 1200;
const HEIGHT = 630;

function escapeAttr(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function previewCardFor(pathname: string, host: string): { imagePath: string; title: string; description: string } {
  const effectivePath = isScreener(host) && COIN.test(pathname) ? `/screener${pathname}` : pathname;
  if (effectivePath === "/rpc" || effectivePath.startsWith("/rpc/")) {
    return {
      imagePath: "/rpc/opengraph-image",
      title: "Blood RPC — 0.01ms Bare-Metal Solana NVMe RPC",
      description: "0.01ms hot RPC, 0.37ms 500-token whale queries, Prophet QUIC writes, Jito dual-rail, and native WebSocket.",
    };
  }
  const mintMatch = effectivePath.match(SCREENER_MINT);
  if (mintMatch) {
    const mint = mintMatch[1];
    return {
      imagePath: `/screener/${mint}/opengraph-image`,
      title: `Blood Screener · ${mint.slice(0, 4)}...${mint.slice(-4)}`,
      description: "Bare-metal Blood SVM terminal with 0% swap fee, BTAP v2 shred stream, and Prophet direct QUIC.",
    };
  }
  const addrMatch = effectivePath.match(EXPLORER_ADDR);
  if (addrMatch) {
    const addr = addrMatch[1];
    return {
      imagePath: `/explorer/address/${addr}/opengraph-image`,
      title: `Blood Explorer · ${addr.slice(0, 4)}...${addr.slice(-4)}`,
      description: "1.25B-account NVMe state, 772M owner-token index, 303M+ signatures, and funding ancestry at 0 external RPC.",
    };
  }
  return {
    imagePath: "/opengraph-image",
    title: "Blood Client — Every block. No RPC.",
    description: "Bare-metal Solana client written in Blood. 0.01ms NVMe RPC, Prophet direct QUIC writes, and 0%-fee swaps.",
  };
}

export function proxy(request: NextRequest) {
  const pathname = request.nextUrl.pathname;
  if (OG_IMAGE_ROUTE.test(pathname)) return NextResponse.next();
  if (!PREVIEW_BOTS.test(request.headers.get("user-agent") ?? "")) return lead(request);

  const meta = (property: string, content: string | number) => `<meta property="${property}" content="${escapeAttr(String(content))}">`;
  const named = (name: string, content: string) => `<meta name="${name}" content="${escapeAttr(content)}">`;
  const host = request.headers.get("host") ?? "";
  const card = previewCardFor(pathname, host);
  const picture = new URL(card.imagePath, mainOf(host)).toString();
  const tags =
    meta("og:site_name", "Blood Client") +
    meta("og:type", "website") +
    meta("og:title", card.title) +
    meta("og:description", card.description) +
    meta("og:image", picture) +
    meta("og:image:type", "image/png") +
    meta("og:image:width", WIDTH) +
    meta("og:image:height", HEIGHT) +
    named("twitter:card", "summary_large_image") +
    named("twitter:title", card.title) +
    named("twitter:description", card.description) +
    named("twitter:image", picture);
  const html = `<!doctype html><html><head><title>${escapeAttr(card.title)}</title>${tags}</head><body></body></html>`;
  return new NextResponse(html, {
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=300", vary: "user-agent" },
  });
}

/** The screener's own address shows the screener, with a coin right behind the slash. All else is at the main one. */
function lead(request: NextRequest): NextResponse {
  const host = request.headers.get("host") ?? "";
  if (!isScreener(host)) return NextResponse.next();
  const url = request.nextUrl.clone();
  const { pathname: path } = url;
  if (path === "/" || COIN.test(path)) {
    url.pathname = path === "/" ? "/screener" : `/screener${path}`;
    return NextResponse.rewrite(url);
  }
  if (path === "/screener" || path.startsWith("/screener/")) {
    url.pathname = path.slice("/screener".length) || "/";
    return NextResponse.redirect(url);
  }
  // At home Next takes both addresses for the same one, and would lead in a circle.
  return host.includes("localhost") ? NextResponse.next() : NextResponse.redirect(new URL(`${path}${url.search}`, mainOf(host)));
}

export const config = {
  // Pages only: files, the feed and framework assets pass through untouched.
  matcher: ["/((?!_next/|api/|.*\\..*).*)"],
};
