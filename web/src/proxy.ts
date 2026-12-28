import { type NextRequest, NextResponse } from "next/server";
import { isScreener, mainOf } from "@/lib/hosts";

// A shared link shows the picture and nothing else: preview bots get a page that only names the
// picture, so no title or description appears next to it.
const PREVIEW_BOTS =
  /TelegramBot|Twitterbot|Discordbot|facebookexternalhit|Facebot|Slackbot|WhatsApp|LinkedInBot|SkypeUriPreview|Pinterest|redditbot|Embedly|Iframely|vkShare|Mastodon|Bluesky/i;

/** Changes whenever the picture does, so that an app that kept the old one fetches it again. */
const PICTURE = "/og.jpg?v=9";
/** A coin's address. */
const COIN = /^\/[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const WIDTH = 1200;
const HEIGHT = 630;

export function proxy(request: NextRequest) {
  if (!PREVIEW_BOTS.test(request.headers.get("user-agent") ?? "")) return lead(request);

  const meta = (property: string, content: string | number) => `<meta property="${property}" content="${content}">`;
  const picture = new URL(PICTURE, request.nextUrl.origin).toString();
  const tags = meta("og:image", picture) + meta("og:image:type", "image/jpeg") + meta("og:image:width", WIDTH) + meta("og:image:height", HEIGHT);
  const html = `<!doctype html><html><head>${tags}<meta name="twitter:card" content="summary_large_image"></head><body></body></html>`;
  return new NextResponse(html, {
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=600", vary: "user-agent" },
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
