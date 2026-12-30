import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import { OWN_LOGOS } from "../src/lib/picture.ts";
import { SOL_MINT, USDC_MINT } from "../src/lib/token.ts";

const WEB = resolve(import.meta.dirname, "..");

test("SOL, the dollars, Bitcoin and Ether have their logos in our own files, because the chain has no picture of them", () => {
  const drawn = [...OWN_LOGOS].filter(([, path]) => path.endsWith(".svg"));
  assert.deepEqual(drawn.map(([mint]) => mint), [SOL_MINT, USDC_MINT, "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", "3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh", "7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs"]);
  for (const [, path] of drawn) {
    const svg = readFileSync(resolve(WEB, `public${path}`), "utf8");
    // one without a size of its own is an empty picture for some browsers
    assert.match(svg, /^\s*<svg(?=[^>]*\swidth="\d+")(?=[^>]*\sheight="\d+")/);
    // nothing in it runs, and nothing is loaded from anywhere
    assert.doesNotMatch(svg, /<script|\son\w+=|(?:href|src)\s*=\s*["']?(?!#)|@import|url\((?!#)/i);
  }
});
