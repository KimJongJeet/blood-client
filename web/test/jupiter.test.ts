import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { mock, test } from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = resolve(__dirname, "..");

let fetchCalls = 0;
mock.method(globalThis, "fetch", async () => {
  fetchCalls += 1;
  throw new Error("External fetch is forbidden in jupiter.ts");
});

const { coins, page } = await import("../src/lib/jupiter.ts");

test("jupiter.ts makes ZERO external fetches and returns clean empty/null responses", async () => {
  fetchCalls = 0;
  assert.deepEqual(await coins("search", "a,b"), { coins: [], full: false });
  assert.deepEqual(await coins("toptrending", "5m"), { coins: [], full: false });
  assert.equal(await page("txs/x"), null);
  assert.equal(await page("holders/x"), null);
  assert.equal(fetchCalls, 0, "jupiter.ts must NEVER call fetch()");
});

test("jupiter.ts contains zero jup.ag URLs", () => {
  const src = readFileSync(resolve(WEB_ROOT, "src/lib/jupiter.ts"), "utf8");
  assert.equal(src.includes("jup.ag"), false, "jupiter.ts must contain zero jup.ag URLs");
});
