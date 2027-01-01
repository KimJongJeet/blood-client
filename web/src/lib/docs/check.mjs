// Says where the docs and the node's source have come apart: node web/src/lib/docs/check.mjs
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import * as facts from "./facts.ts";
import { QUOTES } from "./quotes.ts";

const ROOT = join(import.meta.dirname, "..", "..", "..", "..");
const read = (folder, before = "") =>
  Object.fromEntries(readdirSync(join(ROOT, folder)).filter((name) => /\.(blood|rs|ts)$/.test(name)).map((name) => [before + name, readFileSync(join(ROOT, folder, name), "utf8").replaceAll("\r\n", "\n")]));
const node = read("node");
const files = { ...node };
const packages = readdirSync(join(ROOT, "state/pkg")).map((name) => `state/pkg/${name}/`);
for (const folder of ["amm/", "svm/", "state/app/", ...packages, "web/src/lib/"]) Object.assign(files, read(folder, folder));
// These are programs of their own, with constants of the same names as the node's.
const ALONE = ["dig_main.blood", "shelf_main.blood", "shelf_keeper.blood"];
const source = Object.entries(node).filter(([name]) => !ALONE.includes(name)).map(([, text]) => text).join("\n");
const wrong = [];

// Collect every `const NAME: TYPE = EXPR` in `node/*.blood` so expressions like `HEADER_MAX + RPC_SEED_MAX + 16` resolve cleanly.
const rawConsts = new Map();
for (const match of source.matchAll(/const ([A-Z0-9_]+): \w+ = ([^\n]+)/g)) {
  const expr = match[2].replace(/\/\/.*$/, "").trim();
  if (!rawConsts.has(match[1])) rawConsts.set(match[1], expr);
}

const resolveConst = (name, seen = new Set()) => {
  const expr = rawConsts.get(name);
  if (expr === undefined || seen.has(name)) return { ok: false, raw: expr };
  seen.add(name);
  const terms = expr.split(/([+-])/).map((part) => part.trim()).filter(Boolean);
  let total = 0;
  let sign = 1;
  for (const term of terms) {
    if (term === "+") { sign = 1; continue; }
    if (term === "-") { sign = -1; continue; }
    let n;
    if (/^(?:0x[0-9a-fA-F_]+|\d[\d_]*)$/.test(term)) {
      n = Number(term.replaceAll("_", ""));
    } else if (/^[A-Z0-9_]+$/.test(term)) {
      const sub = resolveConst(term, seen);
      if (!sub.ok) return { ok: false, raw: expr };
      n = sub.value;
    } else {
      return { ok: false, raw: expr };
    }
    total += sign * n;
  }
  seen.delete(name);
  return { ok: true, value: total, raw: expr };
};

for (const [name, value] of Object.entries(facts)) {
  if (typeof value !== "number" || name === "TICKS") continue;
  if (!rawConsts.has(name)) {
    wrong.push(`${name} is not in the source any more`);
    continue;
  }
  const resolved = resolveConst(name);
  if (!resolved.ok) wrong.push(`${name} could not be evaluated from "${resolved.raw}"`);
  else if (resolved.value !== value) wrong.push(`${name} is ${resolved.value} (${resolved.raw}), the docs say ${value}`);
}
for (const [name, { file, text }] of Object.entries(QUOTES)) {
  if (!files[file]?.includes(text)) wrong.push(`the quote "${name}" does not stand in ${file} like that`);
}
console.log(wrong.length ? wrong.join("\n") : `${Object.keys(QUOTES).length} quotes and all numbers match the source`);
process.exit(wrong.length ? 1 : 0);
