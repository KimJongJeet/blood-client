import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { PublicKey } from "@solana/web3.js";
import { base58 } from "../src/lib/base58.ts";
import { follow, type Given, inWords, type Look, readSent, type Sent, Untold } from "../src/lib/journey.ts";

// What a visitor is told while a transaction is on its way, and when the RPC server is asked for help. The clock is ours.

mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000_000 });

const SLOT = 486_871_228;
const waiting = (leaders = 0): Sent => ({ leaders, over: false });
const read = (ms: number, leaders = 1): Sent => ({ leaders, slot: SLOT, ms, over: false });

interface Script {
  by?: Given["by"];
  /** What our node and the RPC server say so many milliseconds after the transaction was handed in. */
  node?(at: number): Sent | null;
  rpc?(at: number): Omit<Look, "node">;
  /** What comes of asking for help. */
  help?(at: number): Omit<Given, "signature">;
}

/** Plays one journey: every sentence that was shown, when help was asked for, how it ended and when. */
async function play({ by = "node", node = () => waiting(), rpc = () => ({ status: "pending" }), help = () => ({ by: "rpc" }) }: Script) {
  const start = Date.now();
  const at = () => Date.now() - start;
  const said: string[] = [];
  const asked: number[] = [];
  let end: string | null = null;
  const say = (words: string) => said.at(-1) !== words && said.push(words);
  void follow({
    give: async (again) => {
      if (!again) return { signature: "S", by };
      asked.push(at());
      return { signature: "S", ...help(at()) };
    },
    look: async () => ({ ...rpc(at()), node: node(at()) }),
    tell: (journey) => say(inWords(journey, "sending")),
  }).then(
    (journey) => (end = inWords(journey, "done")),
    (error: Error) => (end = error instanceof Untold ? `Nobody knows: ${inWords(error.journey, "unknown")}` : `No: ${error.message}`),
  );
  while (end === null) {
    await new Promise((resolve) => setImmediate(resolve));
    mock.timers.tick(100);
  }
  return { said, asked, end: end as string, took: at() };
}

const WAITS = "Our node has it and waits for the next leader.";
const SENT = "Our node sent it straight to the leader.";
const OPEN = "Waiting for the result.";

test("our node takes it to the leader, and nobody is asked for help", async () => {
  const { said, asked, end, took } = await play({
    node: (at) => (at < 300 ? waiting() : at < 900 ? waiting(1) : read(612)),
    rpc: (at) => ({ status: at < 1_500 ? "pending" : "done", slot: at < 1_500 ? undefined : SLOT }),
  });
  assert.deepEqual(said, [WAITS, SENT, `${SENT} In block 486,871,228, 0.6 s after it was sent. ${OPEN}`]);
  assert.equal(end, `${SENT} In block 486,871,228, 0.6 s after it was sent.`);
  assert.deepEqual(asked, []);
  assert.ok(took < 2_200);
});

test("after four seconds an RPC server sends it as well, and our node gets no credit for that", async () => {
  const landed = (leaders: number) => ({
    node: (at: number) => (at < 5_000 ? waiting(leaders) : read(5_013, leaders)),
    rpc: (at: number): Omit<Look, "node"> => ({ status: at < 5_500 ? "pending" : "done" }),
  });
  const alone = await play(landed(0));
  assert.deepEqual(alone.said.slice(0, 2), [WAITS, "An RPC server sent it this time."]);
  assert.equal(alone.end, "An RPC server sent it this time. In block 486,871,228, 5.0 s after it was sent.");
  assert.ok(alone.asked.length === 1 && alone.asked[0] >= 4_000 && alone.asked[0] < 5_000);
  // Two leaders have it, and nobody can tell whose copy it was.
  assert.equal((await play(landed(2))).end, "Our node and an RPC server both sent it. In block 486,871,228, 5.0 s after it was sent.");
});

test("if our node is silent, the RPC server alone sends it", async () => {
  const { said, asked, end } = await play({ by: "rpc", node: () => null, rpc: (at) => ({ status: at < 1_000 ? "pending" : "done", slot: SLOT }) });
  assert.equal(said[0], "An RPC server sent it this time.");
  assert.equal(end, "An RPC server sent it this time. In block 486,871,228.");
  assert.deepEqual(asked, []);
});

test("it was in a block that our node missed", async () => {
  const { asked, end } = await play({ node: () => waiting(1), help: () => ({ by: "node" }), rpc: (at) => ({ status: at < 6_000 ? "pending" : "done", slot: at < 5_000 ? undefined : SLOT }) });
  assert.equal(asked.length, 1);
  assert.equal(end, `${SENT} In block 486,871,228.`);
});

test("a doubt is told, and it ends when no leader takes it any more", async () => {
  const doubt = "The price moved. Try again or allow more slippage.";
  const { said, asked, end, took } = await play({ help: () => ({ by: "node", doubt }), node: (at) => ({ leaders: 0, over: at > 33_000 }) });
  assert.deepEqual(said, [WAITS, "It may not go through. The price moved."]);
  assert.equal(end, "Nobody knows: The price moved. Nobody has seen it in a block.");
  assert.ok(asked.length === 1 && took > 33_000 && took < 35_000);
  const after = await play({ help: () => ({ by: "node", doubt }), node: (at) => (at < 9_000 ? waiting() : read(8_800)), rpc: (at) => ({ status: at < 9_500 ? "pending" : "done" }) });
  assert.equal(after.end, `${SENT} In block 486,871,228, 8.8 s after it was sent.`);
});

test("help that does not come is asked for again", async () => {
  const { asked, end } = await play({
    help: (at) => {
      if (at < 6_000) throw new Error("no connection");
      return { by: "rpc" };
    },
    rpc: (at) => ({ status: at < 8_000 ? "pending" : "done", slot: at < 8_000 ? undefined : SLOT }),
  });
  assert.ok(asked.length >= 5 && asked.length <= 6);
  assert.equal(end, "An RPC server sent it this time. In block 486,871,228.");
});

test("a block that the network left behind does not count", async () => {
  const { asked } = await play({ node: (at) => (at < 1_000 ? waiting(1) : at < 3_000 ? read(700) : at < 6_000 ? waiting(1) : read(5_900)), rpc: (at) => ({ status: at < 7_000 ? "pending" : "done" }) });
  assert.ok(asked.length === 1 && asked[0] >= 4_000);
});

test("it was seen in a block, and there it failed", async () => {
  const { said, end } = await play({ node: () => read(400), rpc: (at) => (at < 1_000 ? { status: "unknown", slot: SLOT } : { status: "failed", slot: SLOT, error: "The price moved." }) });
  assert.deepEqual(said, [WAITS, `${SENT} In block 486,871,228, 0.4 s after it was sent. ${OPEN}`]);
  assert.equal(end, "No: The price moved.");
});

test("nobody says anything for a minute", async () => {
  const silence = await play({ rpc: () => { throw new Error("no connection"); }, help: () => { throw new Error("no connection"); } });
  assert.equal(silence.end, "Nobody knows: Nobody has seen it in a block.");
  assert.ok(silence.took >= 60_000 && silence.took < 62_000);
});

test("to be in a block is no end: it is waited for as long as a blockhash holds, and then nobody knows", async () => {
  const slow = await play({ node: () => read(700), rpc: (at) => ({ status: at < 55_000 ? "unknown" : "done", slot: SLOT }) });
  assert.equal(slow.end, `${SENT} In block 486,871,228, 0.7 s after it was sent.`);
  const { said, end, took, asked } = await play({ node: (at) => ({ ...read(700), over: at > 40_000 }), rpc: () => ({ status: "unknown", slot: SLOT }) });
  assert.deepEqual(said, [WAITS, `${SENT} In block 486,871,228, 0.7 s after it was sent. ${OPEN}`]);
  assert.equal(end, "Nobody knows: It is in block 486,871,228, but nobody can say yet whether it went through.");
  assert.ok(took >= 60_000 && took < 62_000);
  assert.deepEqual(asked, []);
});

test("only our node's own page is read", () => {
  assert.deepEqual(readSent({ leaders: 2, signature: "S", state: "waiting" }), { leaders: 2, over: false });
  assert.deepEqual(readSent({ leaders: 0, state: "over" }), { leaders: 0, over: true });
  assert.deepEqual(readSent({ leaders: 1, state: "read", slot: SLOT, ms: 612 }), { leaders: 1, slot: SLOT, ms: 612, over: false });
  for (const wrong of [null, undefined, {}, [], "waiting", { state: "waiting" }, { leaders: -1, state: "waiting" }, { leaders: 1.5, state: "over" }, { leaders: 1, state: "gone" }, { leaders: 1, state: "read" }, { leaders: 1, state: "read", slot: "1", ms: 2 }]) {
    assert.equal(readSent(wrong), null);
  }
});

test("base58 as the library writes it", () => {
  assert.equal(base58(new TextEncoder().encode("Hello World!")), "2NEpo7TZRRrLZSi2U");
  assert.equal(base58(new Uint8Array(32)), "1".repeat(32));
  assert.equal(base58(new Uint8Array()), "");
  for (let n = 0; n < 200; n++) {
    const bytes = Uint8Array.from({ length: 32 }, (_, i) => (i < n % 5 ? 0 : (n * 131 + i * i * 37) % 256));
    assert.equal(base58(bytes), new PublicKey(bytes).toBase58());
  }
});
