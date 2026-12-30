import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import nodeModule from "node:module";
import { dirname, resolve } from "node:path";
import { afterEach, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { atNode, rpcDoors } from "../src/lib/door.ts";

const FRONT = "https://rpc.bloodclient.app";
const NODE = "https://node.bloodclient.app";

type Resolved = { shortCircuit?: boolean; url: string };
type Hooks = {
  resolve: (specifier: string, context: { parentURL?: string }, next: (specifier: string, context?: object) => Resolved) => Resolved;
  load: (url: string, context: object, next: (url: string, context?: object) => object) => object;
};
const { registerHooks } = nodeModule as unknown as { registerHooks: (hooks: Hooks) => void };
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "server-only") return { shortCircuit: true, url: "virtual:server-only" };
    if (specifier.startsWith("./") && context.parentURL?.startsWith("file:") && !/\.[a-z]+$/.test(specifier)) {
      const file = resolve(dirname(fileURLToPath(context.parentURL)), `${specifier}.ts`);
      if (existsSync(file)) return { shortCircuit: true, url: pathToFileURL(file).href };
    }
    return next(specifier, context);
  },
  load: (url, context, next) =>
    url === "virtual:server-only" ? { shortCircuit: true, format: "module", source: "export {};" } : next(url, context),
});

const NAMES = ["BLOOD_RPC_URL", "NEXT_PUBLIC_RPC_URL", "NODE_URL", "STATE_URL"];
const [before, realFetch] = [NAMES.map((name) => process.env[name]), globalThis.fetch];
afterEach(() => {
  NAMES.forEach((name, i) => { if (before[i] === undefined) delete process.env[name]; else process.env[name] = before[i]; });
  globalThis.fetch = realFetch;
});

/** The server's `rpc()` with these addresses, and where it has asked. */
let copies = 0;
async function serverAt(env: Record<string, string>, answer: (url: string) => Response | Promise<Response>) {
  for (const name of NAMES) delete process.env[name];
  Object.assign(process.env, env);
  const asked: string[] = [];
  globalThis.fetch = (async (url: string | URL | Request) => { asked.push(String(url)); return answer(String(url)); }) as typeof fetch;
  const { rpc } = (await import(`../src/lib/rpc.ts?copy=${++copies}`)) as typeof import("../src/lib/rpc.ts");
  return { rpc, asked };
}
const says = (result: unknown) => Response.json({ jsonrpc: "2.0", id: 1, result });
const full = () => new Response("error code: 1027", { status: 429 });

test("the RPC's public name leads to the node itself, everything else stays as it is", () => {
  assert.equal(atNode(FRONT), `${NODE}/state/rpc`);
  assert.equal(atNode(`${FRONT}/`), `${NODE}/state/rpc`);
  assert.equal(atNode(`${FRONT}/v1/proof/epoch`), `${NODE}/state/v1/proof/epoch`);
  assert.equal(atNode("wss://rpc.bloodclient.app/ws"), "wss://node.bloodclient.app/state/ws");
  for (const other of ["/api/explorer/overview", "https://rpc.bloodclient.app.example.com/v1", "http://127.0.0.1:4795/v1", "https://solana-rpc.publicnode.com"]) {
    assert.equal(atNode(other), other);
  }
});

test("whatever opens a connection to the RPC's public name opens it at the node, and a browser may", () => {
  const src = resolve(dirname(fileURLToPath(import.meta.url)), "../src");
  const code = readdirSync(src, { recursive: true, encoding: "utf8" })
    .filter((file) => /\.tsx?$/.test(file) && !/\bdocs\b/.test(file))
    .map((file) => ({ file: file.replaceAll("\\", "/"), text: readFileSync(resolve(src, file), "utf8") }));
  const named = /\/\/rpc\.bloodclient\.app|\b(DEFAULT_WS_URL|BLOOD_SOCKET_WS_URL|BLOOD_DIRECT_RPC_URL|DIRECT_BLOOD_RPC_ENDPOINT)\b/;
  const asking = code.filter(({ text }) => named.test(text) && /\bfetch\(|new WebSocket\(/.test(text));
  assert.ok(asking.length > 10, "The list is about the pages that ask the node themselves");
  // The server's own way is `rpcDoors`, which the tests below are about.
  assert.deepEqual(asking.filter(({ file, text }) => !/\batNode\(/.test(text) && file !== "lib/rpc.ts").map(({ file }) => file), []);
  const rules = readFileSync(resolve(src, "../next.config.ts"), "utf8");
  for (const host of ["https://*.bloodclient.app", "wss://*.bloodclient.app"]) assert.ok(rules.includes(host), `A browser may not ask ${host}`);
});

test("the server asks its own node first, and the name behind the CDN last", () => {
  const home = `${NODE}/state/rpc`;
  assert.deepEqual(rpcDoors(NODE, undefined, FRONT), [home, FRONT]);
  assert.deepEqual(rpcDoors(NODE, FRONT, FRONT), [home, FRONT]);
  assert.deepEqual(rpcDoors(undefined, undefined, FRONT), [home, FRONT]);
  assert.deepEqual(rpcDoors("http://127.0.0.1:4795/", "http://127.0.0.1:4795/rpc", FRONT), [
    "http://127.0.0.1:4795/rpc",
    "http://127.0.0.1:4795/state/rpc",
    home,
    FRONT,
  ]);
});

test("a site whose environment still names the CDN gets its answers from the node", async () => {
  // This is how every price on the site was lost on 30 December 2026: the CDN had used up its questions for the day.
  const { rpc, asked } = await serverAt({ NODE_URL: NODE, BLOOD_RPC_URL: FRONT }, (url) => (url.startsWith(FRONT) ? full() : says(42)));
  assert.equal(await rpc("getSlot"), 42);
  assert.deepEqual(asked, [`${NODE}/state/rpc`]);
});

test("where nobody hears the question the next address is asked, but a no is an answer", async () => {
  const down = await serverAt({ NODE_URL: NODE }, (url) => {
    if (url.startsWith(NODE)) throw new TypeError("fetch failed");
    return says(7);
  });
  assert.equal(await down.rpc("getSlot"), 7);
  // The node gets a second chance: the first question may have gone over a connection that has died.
  assert.deepEqual(down.asked, [`${NODE}/state/rpc`, `${NODE}/state/rpc`, FRONT]);
  // But nobody sends a transaction twice.
  down.asked.length = 0;
  await down.rpc("sendTransaction", "AQ==");
  assert.deepEqual(down.asked, [`${NODE}/state/rpc`, FRONT]);

  const no = await serverAt({ NODE_URL: NODE }, () => Response.json({ jsonrpc: "2.0", id: 1, error: { code: -32602, message: "Invalid param" } }));
  await assert.rejects(no.rpc("getSlot"), /Invalid param/);
  assert.equal(no.asked.length, 1);

  const none = await serverAt({ NODE_URL: NODE }, full);
  await assert.rejects(none.rpc("getSlot"), /HTTP 429/);
});
