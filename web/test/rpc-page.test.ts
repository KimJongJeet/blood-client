import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { type Answer, askRpc, curlOf, questionOf, readAnswer } from "../src/lib/ask-rpc.ts";
import { bundleOf, findExamples, messageOf } from "../src/lib/examples.ts";
import { findMethods, METHODS, sends } from "../src/lib/methods.ts";
import { slotIn } from "../src/lib/slots.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

/** Runs `job` with a fetch of our own and gives back what was asked. */
async function asking(answer: (url: string) => Response, job: () => Promise<void>): Promise<{ url: string; init?: RequestInit }[]> {
  const own = globalThis.fetch;
  const asked: { url: string; init?: RequestInit }[] = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    asked.push({ url: String(url), init });
    return answer(String(url));
  }) as typeof fetch;
  try {
    await job();
  } finally {
    globalThis.fetch = own;
  }
  return asked;
}

test("a question goes to the node itself as plain text, so that the browser need not ask for leave first", async () => {
  const asked = await asking(
    () => new Response('{"jsonrpc":"2.0","id":1,"result":42}', { headers: { "x-blood-latency-ms": "0.03", "x-blood-source": "blood-state", server: "Caddy" } }),
    async () => {
      const answer = await askRpc("getSlot", []);
      assert.deepEqual([answer.result, answer.text, answer.inside, answer.problem], [42, "42", 0.03, null]);
      assert.deepEqual(answer.heads, [["x-blood-latency-ms", "0.03"], ["x-blood-source", "blood-state"]]);
      assert.ok(answer.ms >= 1);
    },
  );
  assert.deepEqual(asked.map(({ url }) => url), ["https://node.bloodclient.app/state/rpc"]);
  assert.deepEqual(asked[0].init?.headers, { "content-type": "text/plain" });
  assert.deepEqual(JSON.parse(String(asked[0].init?.body)), { jsonrpc: "2.0", id: 1, method: "getSlot", params: [] });
});

test("a browser that does not get through asks this site, and says so when nobody answers", async () => {
  const asked = await asking(
    (url) => {
      if (url.startsWith("https://")) throw new TypeError("Failed to fetch");
      return new Response('{"result":"ok"}');
    },
    async () => assert.equal((await askRpc("getHealth", [])).result, "ok"),
  );
  assert.deepEqual(asked.map(({ url }) => url), ["https://node.bloodclient.app/state/rpc", "/api/rpc"]);
  await asking(
    () => {
      throw new TypeError("Failed to fetch");
    },
    async () => assert.equal((await askRpc("getHealth", [])).problem, "There is no answer right now."),
  );
});

test("an answer is its result, or what is wrong with the question, and a long one is cut", () => {
  assert.deepEqual(readAnswer('{"result":{"a":1}}'), { result: { a: 1 }, text: '{\n  "a": 1\n}', problem: null });
  assert.equal(readAnswer('{"result":null}').text, "null");
  assert.equal(readAnswer('{"error":{"code":-32602,"message":"not a Token account"}}').problem, "not a Token account");
  assert.equal(readAnswer("<html>").problem, "There is no answer right now.");
  const long = readAnswer(`{"result":"${"x".repeat(500_000)}"}`);
  assert.ok(long.text.length < 3_000 && long.text.startsWith('"xxx') && long.text.endsWith("…"));
});

test("every name on the page is a method that our server knows, once", () => {
  const server = /SUPPORTED_HTTP_METHODS: [^=]+= \[([^\]]+)\]/.exec(readFileSync(resolve(ROOT, "state/app/rpc_router.blood"), "utf8"))![1];
  assert.equal(new Set(METHODS.map(({ name }) => name)).size, 71);
  assert.equal(METHODS.length, 71);
  for (const { name } of METHODS) assert.ok(server.includes(`"${name}",`), `${name} is not in state/app/rpc_router.blood`);
  assert.deepEqual(METHODS.filter(sends).map(({ name }) => name).sort(), ["sendBundle", "sendJitoTransaction", "sendTransaction"]);
  const of = (name: string) => METHODS.find((method) => method.name === name)!;
  assert.deepEqual(of("getSlot").params(""), []);
  assert.deepEqual(of("getBlocks").params("100"), [100, 109]);
  assert.deepEqual(of("getAsset").params("mint"), { id: "mint" });
  assert.deepEqual(of("getMultipleAccounts").params("a, b"), [["a", "b"], { encoding: "base64" }]);
  assert.deepEqual(of("simulateBundle").params("a, b"), [{ encodedTransactions: ["a", "b"] }, { skipSigVerify: true }]);
  assert.throws(() => of("blood_verifyGroth16").params("{"));
});

test("the signed part of a transaction is cut out of both versions", () => {
  const signature = (n: number) => new Uint8Array(64).fill(n);
  const old = [0x80, 1, 0, 1, 9, 9, 9];
  const text = (...parts: (number[] | Uint8Array)[]) => Buffer.concat(parts.map((part) => Buffer.from(part))).toString("base64");
  assert.equal(messageOf(text([2], signature(1), signature(2), old)), text(old));
  const first = [0x81, 2, 0, 1, 7, 7, 7];
  assert.equal(messageOf(text(first, signature(1), signature(2))), text(first));
});

test("an example is looked for once, a field without one stays empty, and what sends is never filled", async () => {
  const asked: string[] = [];
  const answer = (result: unknown): Answer => ({ ms: 1, inside: 0, heads: [], text: "", size: 0, problem: null, result });
  const find = findExamples(async (method) => {
    asked.push(method);
    if (method === "getSignaturesForAddress") return answer([{ signature: "failed", err: {} }, { signature: "good", err: null }]);
    return answer(method === "getSlot" ? 1000 : undefined);
  });
  assert.deepEqual([await find("Block"), await find("Signature"), await find("Signature")], ["960", "good", "good"]);
  assert.deepEqual(asked, ["getSlot", "getSignaturesForAddress"]);
  assert.deepEqual([await find("Blockhash"), await find("Signed transaction")], ["", ""]);
  assert.equal(JSON.parse(await find("Proof")).publicInputs.length, 1);
  assert.equal(await bundleOf("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
});

test("a question can be pasted into a terminal, whatever is in it", () => {
  const curl = curlOf(questionOf("getHealth", ["it's"]));
  assert.ok(curl.startsWith("curl https://node.bloodclient.app/state/rpc "));
  assert.ok(curl.endsWith(`-d '{"jsonrpc":"2.0","id":1,"method":"getHealth","params":["it'\\''s"]}'`));
});

test("a method is found by any part of its name, and what begins like it comes first", () => {
  const found = (text: string) => findMethods(text).map((i) => METHODS[i].name);
  assert.equal(found("getProgramAccounts")[0], "getProgramAccounts");
  assert.equal(found("program accounts")[0], "getProgramAccounts");
  assert.equal(found("BLOCK")[0], "getBlock");
  assert.ok(found("token").length > 3 && found("token").every((name) => /token/i.test(name)));
  assert.deepEqual([found(""), found("  "), found("nothing like it")], [[], [], []]);
});

test("only a slot message of the socket is a slot", () => {
  assert.equal(slotIn('{"method":"slotNotification","params":{"result":{"parent":9,"root":1,"slot":10},"subscription":1}}'), 10);
  for (const other of ['{"id":1,"result":1303}', '{"params":{"result":{"slot":"10"}}}', "", null, "{"]) assert.equal(slotIn(other), null);
});
