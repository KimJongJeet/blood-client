import { type NextRequest, NextResponse } from "next/server";
import { isScreener, mainOf } from "@/lib/hosts";

// A shared link shows only a picture: preview bots receive `public/og.jpg` and nothing else
// (no title, no description, no site_name) so social cards render a clean full-bleed image.
const PREVIEW_BOTS =
  /TelegramBot|Twitterbot|Discordbot|facebookexternalhit|Facebot|Slackbot|WhatsApp|LinkedInBot|SkypeUriPreview|Pinterest|redditbot|Embedly|Iframely|vkShare|Mastodon|Bluesky/i;

/** Changes whenever `public/og.jpg` does, so apps that cached an older preview fetch the new image. */
const PICTURE = "/og.jpg?v=9";
/** A coin's address. */
const COIN = /^\/[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const OG_IMAGE_ROUTE = /\/(opengraph-image|twitter-image)$/;
const WIDTH = 1200;
const HEIGHT = 630;

function escapeAttr(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function previewOriginFor(request: NextRequest): string {
  const host = request.headers.get("host") ?? "";
  if (isScreener(host)) return mainOf(host);
  if (host && !host.includes("localhost") && !host.startsWith("127.0.0.1")) {
    return mainOf(host);
  }
  return request.nextUrl.origin;
}

export function proxy(request: NextRequest) {
  const pathname = request.nextUrl.pathname;
  if (OG_IMAGE_ROUTE.test(pathname)) return NextResponse.next();
  if (!PREVIEW_BOTS.test(request.headers.get("user-agent") ?? "")) return lead(request);

  const meta = (property: string, content: string | number) =>
    `<meta property="${property}" content="${escapeAttr(String(content))}">`;
  const named = (name: string, content: string) =>
    `<meta name="${name}" content="${escapeAttr(content)}">`;
  const picture = new URL(PICTURE, previewOriginFor(request)).toString();
  const tags =
    meta("og:image", picture) +
    meta("og:image:type", "image/jpeg") +
    meta("og:image:width", WIDTH) +
    meta("og:image:height", HEIGHT) +
    named("twitter:card", "summary_large_image") +
    named("twitter:image", picture);
  const html = `<!doctype html><html><head>${tags}</head><body></body></html>`;
  return new NextResponse(html, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "public, max-age=300",
      vary: "user-agent",
      "x-content-type-options": "nosniff",
      "x-frame-options": "DENY",
      "referrer-policy": "strict-origin-when-cross-origin",
    },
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
