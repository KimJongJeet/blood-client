import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = resolve(__dirname, "..");

const EMOJI_RE = /\p{Extended_Pictographic}/u;
const PRIVATE_HOST_RE = /\bfly\.dev\b|\bflycast\b|\.[a-z0-9-]+\.internal\b/i;

function readWebFile(relPath: string): string {
  return readFileSync(resolve(WEB_ROOT, relPath), "utf8");
}

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[\s;{(,])\/\/.*$/gm, "$1");
}

function extractFunctionBlock(source: string, fnName: string): string | null {
  const startRe = new RegExp(`export\\s+function\\s+${fnName}\\s*\\(`);
  const match = startRe.exec(source);
  if (!match) return null;
  const openBrace = source.indexOf("{", match.index);
  if (openBrace === -1) return null;
  let depth = 0;
  for (let i = openBrace; i < source.length; i++) {
    const ch = source[i];
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return source.slice(match.index, i + 1);
    }
  }
  return null;
}

function findLeakedIpv4(source: string): string[] {
  const matches = source.matchAll(/\b(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\b/g);
  const found: string[] = [];
  for (const m of matches) {
    const full = m[0];
    const octets = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
    if (!octets.every((n) => n >= 0 && n <= 255)) continue;
    const start = m.index ?? 0;
    const end = start + full.length;
    const prev = source[start - 1] ?? "";
    const next = source[end] ?? "";
    if (prev === "." || next === ".") continue;
    found.push(full);
  }
  return found;
}

// ---------------------------------------------------------------------------
// 1. Homepage Hero (`Scene.tsx`) Storefront CTAs
// ---------------------------------------------------------------------------

test('Scene.tsx links primary CTAs to /rpc and /screener (not "Read the docs" or "Explore nodes") and keeps "Every block. Verified." + SwapCard', () => {
  const src = readWebFile("src/components/Scene.tsx");
  const code = stripComments(src);

  assert.ok(
    code.includes("Every block. Verified."),
    'Scene.tsx must keep the "Every block. Verified." headline',
  );
  assert.match(
    code,
    /import\s+\{[^}]*\bSwapCard\b[^}]*\}\s+from\s+["']\.\/trade\/SwapCard["']/,
    "Scene.tsx must import SwapCard",
  );
  assert.match(code, /<SwapCard\b/, "Scene.tsx must render <SwapCard />");

  assert.match(
    code,
    /<ButtonLink\b[^>]*href=["']\/rpc["']/,
    'Scene.tsx must link primary CTA to "/rpc"',
  );
  assert.match(
    code,
    /<ButtonLink\b[^>]*href=["']\/screener["']/,
    'Scene.tsx must link secondary CTA to "/screener"',
  );

  assert.doesNotMatch(
    code,
    /Read the docs/i,
    'Scene.tsx must not render legacy "Read the docs" CTA',
  );
  assert.doesNotMatch(
    code,
    /Explore nodes/i,
    'Scene.tsx must not render legacy "Explore nodes" CTA',
  );
});

// ---------------------------------------------------------------------------
// 2. Homepage Flagship Directory (`Explore.tsx`)
// ---------------------------------------------------------------------------

test("Explore.tsx links flagship cards to /rpc, /screener, /explorer, and /bank", () => {
  const src = readWebFile("src/components/Explore.tsx");
  const code = stripComments(src);

  for (const route of ["/rpc", "/screener", "/explorer", "/bank"] as const) {
    assert.ok(
      code.includes(`"${route}"`) || code.includes(`'${route}'`),
      `Explore.tsx must link to flagship route ${route}`,
    );
  }
  assert.match(code, /<Way\b/, "Explore.tsx must render its cards as links of the site");
});

// ---------------------------------------------------------------------------
// 3. Native Token Navigation (`Coin.tsx`)
// ---------------------------------------------------------------------------

test("Coin.tsx routes CoinChip and CoinBand primary CTA in-app to /screener/${coin.mint} instead of off-site pump.fun", () => {
  const src = readWebFile("src/components/Coin.tsx");
  const code = stripComments(src);

  const chipBlock = extractFunctionBlock(code, "CoinChip");
  assert.ok(chipBlock, "Coin.tsx must export CoinChip()");
  assert.ok(
    chipBlock.includes("/screener/${coin.mint}"),
    "CoinChip must route in-app to /screener/${coin.mint}",
  );
  assert.doesNotMatch(
    chipBlock,
    /\bbuyAt\s*\(|pump\.fun/i,
    "CoinChip must not route off-site to pump.fun",
  );

  const bandBlock = extractFunctionBlock(code, "CoinBand");
  assert.ok(bandBlock, "Coin.tsx must export CoinBand()");
  assert.match(
    bandBlock,
    /<ButtonLink\b[^>]*href=\{`\/screener\/\$\{coin\.mint\}`\}/,
    "CoinBand primary ButtonLink CTA must route in-app to /screener/${coin.mint}",
  );
  assert.doesNotMatch(
    bandBlock,
    /<ButtonLink\b[^>]*buyAt\s*\(|Buy on pump\.fun/i,
    'CoinBand primary ButtonLink CTA must not link to buyAt(coin.mint) or say "Buy on pump.fun"',
  );
});

// ---------------------------------------------------------------------------
// 4. Screener Header Hygiene (`screener/Strip.tsx`)
// ---------------------------------------------------------------------------

test('screener/Strip.tsx does not render "behind the block" lag text', () => {
  const src = readWebFile("src/components/screener/Strip.tsx");
  const code = stripComments(src);

  assert.doesNotMatch(
    code,
    /behind the block/i,
    'screener/Strip.tsx must not render "behind the block" lag text',
  );
  assert.doesNotMatch(
    code,
    /launches\.late\b/,
    "screener/Strip.tsx must not display launches.late lag counter in the strip",
  );
});

// ---------------------------------------------------------------------------
// 5. Pictures of shared links & Root Metadata (`layout.tsx`)
// ---------------------------------------------------------------------------

// What is on the card of a coin, and who gets it: `coin-card.test.ts`.
test("a coin has a card of its own, and every other page shows public/og.jpg", () => {
  assert.equal(existsSync(resolve(WEB_ROOT, "public/og.jpg")), true);
  assert.match(readWebFile("src/app/layout.tsx"), /url: "\/og\.jpg/);
  assert.equal(existsSync(resolve(WEB_ROOT, "src/app/screener/[mint]/card.jpg/route.ts")), true);
  assert.match(readWebFile("src/app/screener/[mint]/page.tsx"), /images: \[\{ url: `\/screener\/\$\{mint\}\/card\.jpg`, width: 1200, height: 630 \}\]/);
  // Next would put a picture with such a name into the head of the page by itself, beside that one.
  const named = (readdirSync(resolve(WEB_ROOT, "src/app"), { recursive: true }) as string[]).filter((name) => /(opengraph|twitter)-image\./.test(name));
  assert.deepEqual(named, []);

  const layoutSrc = readWebFile("src/app/layout.tsx");
  const layoutCode = stripComments(layoutSrc);

  assert.match(
    layoutCode,
    /\bmetadataBase\s*:/,
    "layout.tsx must configure metadataBase in root metadata",
  );
  assert.ok(
    layoutCode.includes("summary_large_image"),
    'layout.tsx must configure Twitter card "summary_large_image"',
  );
});

test("storefront cleanup files contain zero emojis, leaked IPv4 addresses, or Fly/internal hostnames", () => {
  const audited = [
    "src/components/Scene.tsx",
    "src/components/Explore.tsx",
    "src/components/Coin.tsx",
    "src/components/screener/Strip.tsx",
    "src/components/rpc/RpcBenchmark.tsx",
    "src/components/rpc/RpcWorkbench.tsx",
  ] as const;

  for (const rel of audited) {
    const src = readWebFile(rel);
    const emojiMatch = EMOJI_RE.exec(src);
    assert.equal(
      emojiMatch,
      null,
      `${rel} must not contain emojis (found "${emojiMatch?.[0] ?? ""}")`,
    );
    const hostMatch = PRIVATE_HOST_RE.exec(src);
    assert.equal(
      hostMatch,
      null,
      `${rel} must not leak private Fly or internal hostnames (found "${hostMatch?.[0] ?? ""}")`,
    );
    const ips = findLeakedIpv4(src);
    assert.deepEqual(
      ips,
      [],
      `${rel} must not leak bare-metal or private IPv4 addresses (found: ${ips.join(", ")})`,
    );
  }
});
