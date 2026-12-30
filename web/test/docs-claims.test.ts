import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { QUOTES } from "../src/lib/docs/quotes.ts";

// The docs promise what is there, and nothing else.

const WEB = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (path: string) => readFileSync(resolve(WEB, path), "utf8").replaceAll("\r\n", "\n");
const CHAPTERS = "src/components/docs/chapters";
const pages = [...readdirSync(resolve(WEB, CHAPTERS)).filter((name) => name.endsWith(".tsx")).map((name) => `${CHAPTERS}/${name}`), "src/lib/docs/chapters.ts", "src/lib/road.ts"];

test("every method that our server answers is in the docs, and no other", () => {
  const server = read("../state/src/rpc.rs");
  const arms = [...server.matchAll(/^ {12}((?:\| )?"[A-Za-z][A-Za-z0-9_]*"(?: \| "[A-Za-z][A-Za-z0-9_]*")*)(?: if [^\n]*)?(?: => |\n| =>)/gm)];
  const answered = new Set(arms.flatMap(([, names]) => [...names.matchAll(/"([^"]+)"/g)].map(([, name]) => name)).filter((name) => /^(get|send|simulate|is|minimum|blood_)/.test(name)));
  assert.ok(answered.size > 60, `only ${answered.size} methods were found in state/src/rpc.rs`);

  const page = read(`${CHAPTERS}/BloodRpcApi.tsx`);
  const missing = [...answered].filter((name) => !page.includes(name));
  assert.deepEqual(missing, [], "answered by the server, but not in the docs");
  const methods = page.slice(page.indexOf('<Part id="methods">'), page.indexOf('<Part id="fees">'));
  const named = new Set([...methods.matchAll(/\b(?:get[A-Z][A-Za-z0-9]+|simulate[A-Z][A-Za-z]+|send[A-Z][A-Za-z]+|blood_[A-Za-z]+)\b/g)].map(([name]) => name));
  // Named there because they are not answered.
  for (const name of ["getInflationReward", "getLargestAccounts"]) named.delete(name);
  assert.deepEqual([...named].filter((name) => !answered.has(name)), [], "in the docs, but the server does not know it");
});

test("the docs and the roadmap name no outside service, no old address and no boast", () => {
  const never: [string, RegExp][] = [
    ["an RPC that is not ours", /upstream RPC|failover RPC|legacy public RPC|Helius|QuickNode|Triton/i],
    ["a name of a plan", /\bWave [A-Z0-9]\b|Blood-first|Level 3\b/i],
    ["the address with the daily limit", /(?<!g)rpc\.bloodclient\.app/],
    ["a count of accounts that changes every day", /\b\d[\d.,]*\s?[MB]\+/],
    ["how fast it is", /\b0\.\d+ ?ms\b|sub-millisecond|sub-\d+ ms/i],
  ];
  for (const path of pages) {
    const text = read(path);
    for (const [what, pattern] of never) assert.equal(pattern.exec(text)?.[0], undefined, `${path} names ${what}`);
  }
});

test("the bundle in the docs is tried without its signatures", () => {
  const question = /SIMULATE_BUNDLE_REQUEST = `([^`]+)`/.exec(read(`${CHAPTERS}/JitoMevShield.tsx`))?.[1];
  assert.equal(JSON.parse(question ?? "{}").params?.[1].skipSigVerify, true);
  assert.match(read(`${CHAPTERS}/BloodRpcApi.tsx`), /\["simulateBundle", "[^"]*skipSigVerify/);
});

test("every quote in the docs stands in its file, word for word", () => {
  for (const [name, { file, text }] of Object.entries(QUOTES)) {
    const source = read(file.includes("/") ? `../${file}` : `../node/${file}`);
    assert.ok(source.includes(text), `the quote "${name}" does not stand in ${file} like that`);
  }
});
