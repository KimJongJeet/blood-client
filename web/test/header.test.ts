import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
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

test("the launchpad stands in the menu, but nothing leads there yet", () => {
  assert.ok(list("MAIN").includes('"/launchpad"'));
  assert.match(header, /const SHUT = "\/launchpad";/);
  // Both menus turn it into words before they make a link of anything.
  assert.equal(header.split("if (href === SHUT) return <span").length - 1, 2);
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
