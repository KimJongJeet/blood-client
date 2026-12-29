import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { RPC_GLYPH } from "../src/lib/art.ts";

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[\s;{(,])\/\/.*$/gm, "$1");
}

function extractCssBlock(css: string, headerPattern: RegExp): string | null {
  const match = headerPattern.exec(css);
  if (!match) return null;
  const openBrace = css.indexOf("{", match.index + match[0].length - 1);
  if (openBrace === -1) return null;
  let depth = 0;
  for (let i = openBrace; i < css.length; i++) {
    const ch = css[i];
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return css.slice(openBrace, i + 1);
    }
  }
  return null;
}

test("RPC_GLYPH pixel art matches header scale, rectangular grid, valid hex inks, and contrast requirements", () => {
  assert.equal(typeof RPC_GLYPH, "string", "RPC_GLYPH must be exported as a string");
  const trimmed = RPC_GLYPH.trim();
  assert.ok(trimmed.length > 0, "RPC_GLYPH must be non-empty");

  const rows = trimmed.split(/\r?\n/).map((row) => row.trim());
  assert.ok(
    rows.length >= 9 && rows.length <= 14,
    `RPC_GLYPH height must be between 9 and 14 rows (got ${rows.length})`,
  );

  const width = rows[0].length;
  assert.ok(
    width >= 9 && width <= 15,
    `RPC_GLYPH width must be between 9 and 15 columns (got ${width})`,
  );

  for (let y = 0; y < rows.length; y++) {
    const row = rows[y];
    assert.equal(
      row.length,
      width,
      `RPC_GLYPH row ${y} width (${row.length}) must match first row width (${width})`,
    );
    assert.match(
      row,
      /^[.0-9a-d]+$/,
      `RPC_GLYPH row ${y} contains invalid pixel characters: "${row}"`,
    );
  }

  assert.match(
    trimmed,
    /[cd]/,
    "RPC_GLYPH must include bright highlight ink (c or d) to stay crisp over dark/blood surfaces",
  );
  assert.match(
    trimmed,
    /[789a]/,
    "RPC_GLYPH must include blood ink (7, 8, 9, or a) to match Blood Client palette",
  );
});

test("globals.css defines crisp runs-sm drips, rpc-gleam animation, rpc-frame-gleam utility, and reduced-motion guard", () => {
  const css = readFileSync(new URL("../src/app/globals.css", import.meta.url), "utf8");

  const runsSmBlock = extractCssBlock(css, /@utility\s+runs-sm\b\s*\{/);
  assert.ok(runsSmBlock, "globals.css must define @utility runs-sm");
  assert.match(
    runsSmBlock,
    /shape-rendering\s*(?:=|%3D)\s*(?:['"]|%27|%22)?crispEdges/i,
    "@utility runs-sm must use shape-rendering='crispEdges' for crisp pixel drips",
  );

  const gleamKeyframes = extractCssBlock(css, /@keyframes\s+rpc-gleam\b\s*\{/);
  assert.ok(gleamKeyframes && gleamKeyframes.length > 2, "globals.css must define @keyframes rpc-gleam");

  const gleamUtility = extractCssBlock(css, /@utility\s+rpc-frame-gleam\b\s*\{/);
  assert.ok(gleamUtility && gleamUtility.length > 2, "globals.css must define @utility rpc-frame-gleam");

  const reducedMotionBlock = extractCssBlock(css, /@media\s*\(\s*prefers-reduced-motion\s*:\s*reduce\s*\)\s*\{/);
  assert.ok(reducedMotionBlock, "globals.css must keep @media (prefers-reduced-motion: reduce) guard intact");
  assert.match(
    reducedMotionBlock,
    /animation\s*:\s*none\s*!important/i,
    "prefers-reduced-motion guard must disable animations with animation: none !important",
  );
});

test("RpcNavButton.tsx uses Blood-native pixel primitives, font-sans, desktop/mobile variants, and avoids blurry neon shadows", () => {
  const source = readFileSync(new URL("../src/components/RpcNavButton.tsx", import.meta.url), "utf8");
  const code = stripComments(source);

  assert.match(code, /\busePixels\b/, "RpcNavButton.tsx must use usePixels for live pixel blood motion");
  assert.match(code, /\bRPC_GLYPH\b/, "RpcNavButton.tsx must render RPC_GLYPH");
  assert.match(code, /\bruns-sm\b/, "RpcNavButton.tsx must use runs-sm pixel drips");
  assert.match(code, /\brpc-frame-gleam\b/, "RpcNavButton.tsx must use rpc-frame-gleam");
  assert.match(code, /<Pixels\b/, "RpcNavButton.tsx must render <Pixels />");
  assert.match(code, /\bfont-sans\b/, "RpcNavButton.tsx must use font-sans to match site nav typography");

  assert.doesNotMatch(
    code,
    /\bfont-mono\b/,
    "RpcNavButton.tsx must not use font-mono",
  );
  assert.doesNotMatch(
    code,
    /0[_ ]0[_ ][1-9]\d*px/i,
    "RpcNavButton.tsx must not use blurry SaaS neon glow shadows",
  );
  assert.doesNotMatch(
    code,
    /size-\[2px\]/,
    "RpcNavButton.tsx must not render stray 2px inner corner dots inside rounded corners",
  );

  assert.match(code, /["']desktop["']/, "RpcNavButton.tsx must support desktop variant");
  assert.match(code, /["']mobile["']/, "RpcNavButton.tsx must support mobile variant");
  assert.match(code, /\baria-current\s*=/, "RpcNavButton.tsx must set aria-current");
});

test("Header.tsx imports and renders RpcNavButton for /rpc in streamlined MAIN and moves Pulse, Verify, Nodes into MORE", () => {
  const source = readFileSync(new URL("../src/components/Header.tsx", import.meta.url), "utf8");
  const code = stripComments(source);

  assert.match(
    code,
    /import\s+(?:\{[^}]*\bRpcNavButton\b[^}]*\}|\bRpcNavButton\b)\s+from\s+["'](?:\.\/|@\/components\/)RpcNavButton(?:\.tsx)?["']/,
    "Header.tsx must import RpcNavButton",
  );
  assert.match(code, /<RpcNavButton\b/, "Header.tsx must render <RpcNavButton>");
  assert.match(
    code,
    /(?:===\s*["']\/rpc["']|["']\/rpc["']\s*===)/,
    "Header.tsx must route /rpc to RpcNavButton",
  );

  const mainMatch = /const\s+MAIN(?:\s*:\s*Entry\[\])?\s*=\s*\[([\s\S]*?)\];/.exec(code);
  assert.ok(mainMatch, "Header.tsx must define MAIN navigation entries");

  const entries = [...mainMatch[1].matchAll(/\[\s*["']([^"']+)["']\s*,\s*["']([^"']+)["']\s*\]/g)].map(
    ([, href, label]) => [href, label] as const,
  );
  const rpcIndex = entries.findIndex(([href, label]) => href === "/rpc" && label === "RPC");
  assert.notEqual(rpcIndex, -1, 'MAIN must include ["/rpc", "RPC"]');
  assert.equal(
    entries.some(([href]) => href === "/pulse" || href === "/verify" || href === "/nodes"),
    false,
    "MAIN must keep /pulse, /verify, and /nodes inside MORE",
  );

  const moreMatch = /const\s+MORE(?:\s*:\s*\[string,\s*Entry\[\]\][\s\S]*?)?=\s*\[([\s\S]*?)\];/.exec(code);
  assert.ok(moreMatch, "Header.tsx must define MORE navigation entries");
  assert.match(moreMatch[1], /["']\/pulse["']/, 'MORE must include "/pulse"');
  assert.match(moreMatch[1], /["']\/verify["']/, 'MORE must include "/verify"');
  assert.match(moreMatch[1], /["']\/nodes["']/, 'MORE must include "/nodes"');
});
