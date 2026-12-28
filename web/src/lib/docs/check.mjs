// Says where the docs and the node's source have come apart: node web/src/lib/docs/check.mjs
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import * as facts from "./facts.ts";
import { QUOTES } from "./quotes.ts";

const ROOT = join(import.meta.dirname, "..", "..", "..", "..");
const read = (folder, before = "") =>
  Object.fromEntries(readdirSync(join(ROOT, folder)).filter((name) => name.endsWith(".blood")).map((name) => [before + name, readFileSync(join(ROOT, folder, name), "utf8").replaceAll("\r\n", "\n")]));
const node = read("node");
const files = { ...node, ...read("amm", "amm/") };
const source = Object.values(node).join("\n");
const wrong = [];

for (const [name, value] of Object.entries(facts)) {
  if (typeof value !== "number" || name === "TICKS") continue;
  const found = source.match(new RegExp(`const ${name}: \\w+ = ([\\w]+)`));
  if (!found) wrong.push(`${name} is not in the source any more`);
  else if (Number(found[1].replaceAll("_", "")) !== value) wrong.push(`${name} is ${found[1]}, the docs say ${value}`);
}
for (const [name, { file, text }] of Object.entries(QUOTES)) {
  if (!files[file]?.includes(text)) wrong.push(`the quote "${name}" does not stand in ${file} like that`);
}
console.log(wrong.length ? wrong.join("\n") : `${Object.keys(QUOTES).length} quotes and all numbers match the source`);
process.exit(wrong.length ? 1 : 0);
