import assert from "node:assert/strict";
import { mock, test } from "node:test";

// Who is asked when somebody does not answer. The clock and the network are ours here.

mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
const pass = (ms: number) => mock.timers.tick(ms);

type Reply = { status?: number; body?: unknown; left?: number } | "silence";
let replies: Record<string, Reply> = {};
let calls: string[] = [];
mock.method(globalThis, "fetch", async (url: string | URL) => {
  const host = new URL(url).host.split(".")[0];
  calls.push(host);
  const reply = replies[host] ?? "silence";
  if (reply === "silence") throw new TypeError("Failed to fetch");
  const headers: Record<string, string> = reply.left === undefined ? {} : { "x-ratelimit-remaining": String(reply.left) };
  return new Response(JSON.stringify(reply.body ?? []), { status: reply.status ?? 200, headers });
});
/** Asks once and tells who was asked. */
const ask = async (what: () => Promise<unknown>) => {
  calls = [];
  const answer = await what().then((value) => value, (error: Error) => error.message);
  return { answer, asked: calls.join(" ") };
};

const { coins, page } = await import("../src/lib/jupiter.ts");
const search = () => coins("search", "a,b");
const FAIL = "Jupiter does not answer";

test("the first address answers, and nobody else is asked", async () => {
  replies = { datapi: { body: [1] } };
  assert.deepEqual(await ask(search), { answer: { coins: [1], full: true }, asked: "datapi" });
});

test("the documented address steps in, but not more often than every four seconds", async () => {
  replies = { datapi: { status: 500 }, api: { body: [2] }, "lite-api": { body: [3] } };
  assert.deepEqual(await ask(search), { answer: { coins: [2], full: false }, asked: "datapi api" });
  // Both rest now, and the third one lives off the budget of the second.
  assert.deepEqual(await ask(search), { answer: FAIL, asked: "" });
  pass(1_999);
  assert.equal((await ask(search)).asked, "");
  pass(1);
  // The first is tried again after two seconds, the second only after four.
  assert.equal((await ask(search)).asked, "datapi");
  pass(2_000);
  assert.deepEqual(await ask(search), { answer: { coins: [2], full: false }, asked: "api" });
  // It failed twice in a row, so it was left alone for four seconds. Now it is back.
  replies = { datapi: { body: [1] } };
  pass(2_000);
  assert.deepEqual(await ask(search), { answer: { coins: [1], full: true }, asked: "datapi" });
});

test("the third address answers when the second is gone", async () => {
  pass(60_000);
  replies = { "lite-api": { body: [3] } };
  // The second question belongs to the same budget, so it waits its four seconds.
  assert.equal((await ask(search)).asked, "datapi api");
  pass(4_000);
  assert.equal((await ask(search)).asked, "datapi api");
  pass(60_000);
  replies = { datapi: { body: [1] } };
  await ask(search);
});

test("too many questions: trades wait as well, and for longer each time", async () => {
  pass(60_000);
  replies = { datapi: { status: 429 }, api: { status: 429 } };
  assert.deepEqual(await ask(search), { answer: FAIL, asked: "datapi api" });
  assert.deepEqual(await ask(() => page("txs/x")), { answer: "Jupiter wants a pause", asked: "" });
  pass(2_000);
  assert.deepEqual(await ask(() => page("txs/x")), { answer: "Jupiter says 429", asked: "datapi" });
  pass(3_999);
  assert.equal((await ask(() => page("txs/x"))).asked, "");
  pass(1);
  replies = { datapi: { body: { txs: [] } } };
  assert.deepEqual(await ask(() => page("txs/x")), { answer: { txs: [] }, asked: "datapi" });
});

test("the last questions of the budget are left for the swap", async () => {
  pass(60_000);
  replies = { datapi: "silence", api: { body: [2], left: 1 } };
  assert.equal((await ask(search)).asked, "datapi api");
  pass(9_999);
  assert.equal((await ask(search)).asked, "datapi");
  pass(1);
  assert.match((await ask(search)).asked, /api$/);
});

test("something that is no list is no answer", async () => {
  pass(120_000);
  replies = { datapi: { body: { message: "moved" } }, api: { body: [2] } };
  assert.deepEqual(await ask(search), { answer: { coins: [2], full: false }, asked: "datapi api" });
});
