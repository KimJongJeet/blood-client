import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import { SOL_MINT, USDC_MINT } from "../src/lib/token.ts";

const WEB = resolve(import.meta.dirname, "..");
const route = readFileSync(resolve(WEB, "src/app/api/coin-image/[mint]/route.ts"), "utf8");

test("SOL and the dollars have their logos in our own files, because the chain has no picture of them", () => {
  const logos = new Map([...route.matchAll(/\["([1-9A-HJ-NP-Za-km-z]{32,44})", "(\/tokens\/[a-z]+\.svg)"\]/g)].map(([, mint, path]) => [mint, path]));
  assert.deepEqual([...logos.keys()], [SOL_MINT, USDC_MINT, "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB"]);
  for (const path of logos.values()) {
    const file = resolve(WEB, `public${path}`);
    assert.ok(existsSync(file), `${path} is there`);
    const svg = readFileSync(file, "utf8");
    assert.match(svg, /^\s*<svg[\s>]/);
    // nothing in it runs, and nothing is loaded from anywhere
    assert.doesNotMatch(svg, /<script|\son\w+=|(?:href|src)\s*=\s*["']?(?!#)|@import|url\((?!#)/i);
  }
  // both ways of asking hand it out before anybody looks at the chain
  assert.equal(route.match(/const own = ownLogo\(mint\);\s+if \(own\) return own;\s+const \{ image, hit \} = await resolveCoinImage\(mint\);/g)?.length, 2);
});
