import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import "./draw.ts";
import "./site.ts";
import { DOWN, BARS, CROSS, GLYPHS, PURSE, TRACKER } from "../src/lib/glyphs.ts";
import { Field } from "../src/lib/pixels.ts";
import { ground, paint, type Tab } from "../src/lib/vein.ts";

const header = readFileSync(new URL("../src/components/Header.tsx", import.meta.url), "utf8");
const list = (name: string) => {
  const found = new RegExp(`const ${name}: .*? = \\[([\\s\\S]*?)\\n\\];`).exec(header);
  assert.ok(found, `Header.tsx has ${name}`);
  return [...found[1].matchAll(/\[("[^"]+"|OURS|BLOOD), "[^"]+"\]/g)].map(([, href]) => href);
};

test("every page of the menu has a picture of eleven by eleven pixels in the inks of the site", () => {
  const pages = [...list("MAIN"), ...list("MORE")];
  assert.ok(pages.length > 25, `${pages.length} pages`);
  for (const href of pages.filter((href) => href.startsWith('"'))) assert.ok(GLYPHS[href.slice(1, -1)], `${href} has a picture`);
  for (const [name, art] of Object.entries(GLYPHS)) {
    const rows = art.trim().split("\n");
    assert.equal(rows.length, 11, `${name} is ${rows.length} high`);
    for (const row of rows) assert.match(row, /^[.0-9a-d]{11}$/, `${name}: "${row}"`);
  }
  for (const art of [TRACKER, PURSE, BARS, CROSS, DOWN]) assert.equal(new Set(art.trim().split("\n").map((row) => row.length)).size, 1);
});

test("every page in the menu can be gone to, the launchpad as well", () => {
  assert.ok(list("MAIN").includes('"/launchpad"'));
  assert.doesNotMatch(header, /aria-disabled|SHUT/);
});

test("no page is fetched because a link to it can be seen", () => {
  const src = new URL("../src/", import.meta.url);
  const eager = readdirSync(src, { recursive: true, encoding: "utf8" }).filter((file) => file.endsWith(".tsx")).flatMap((file) => {
    const text = readFileSync(new URL(file.replaceAll("\\", "/"), src), "utf8");
    if (file.endsWith("Way.tsx") || !text.includes('from "next/link"')) return [];
    // From one link to the next, so that all that stands in a tag is there, and a little more.
    return text.split(/<Link(?=\s)/).slice(1).flatMap((tag) => (tag.split("</Link>")[0].includes("prefetch={false}") ? [] : [`${file}: <Link${tag.slice(0, 60).replace(/\s+/g, " ")}`]));
  });
  assert.deepEqual(eager, [], "Way fetches a page when somebody comes near its link");
});

test("the header has its shape before any script runs", async () => {
  // Our coin has its place in the picture of the server, under its name and to be seen, before anybody has asked for it.
  const { CoinChip } = await import("../src/components/Coin.tsx");
  const chip = renderToStaticMarkup(createElement(CoinChip));
  assert.match(chip, /href="\/screener\/SNKYX2Lf3g146FMDXri48Cqi9cWi3SStbno74Ndpump"/);
  assert.match(chip, />\$BLOOD</);
  assert.doesNotMatch(chip, /style="opacity:0/);
  // What else stands there goes by the width alone and never waits for the coin.
  assert.doesNotMatch(header, /useCoin/);
});

test("blood fills the tab it is wanted behind and leaves the others alone", () => {
  const [width, height] = [200, 30];
  const field = new Field(width, height);
  const still = ground(width, height);
  const tabs: Tab[] = [{ from: 20, to: 70, want: 1, level: 0 }, { from: 100, to: 150, want: 0, level: 0 }];
  for (let i = 0; i < 40; i++) paint(field, i / 20, 1 / 20, tabs, still);
  const red = (x: number) => Array.from({ length: height }, (_, y) => field.at[y * width + x]).filter((ink) => ink >= 5).length;
  assert.equal(tabs[0].level, 1);
  assert.ok(red(45) >= height - 5, `${red(45)} pixels of blood behind the tab`);
  assert.ok(red(125) <= 7, `${red(125)} pixels of blood under the other`);
  tabs[0].want = 0;
  for (let i = 40; i < 90; i++) paint(field, i / 20, 1 / 20, tabs, still);
  assert.ok(red(45) <= 7, `${red(45)} pixels of blood when it has gone back`);
});
