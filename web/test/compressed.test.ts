// The proof of a compressed account in the browser, with the real accounts that the package has as examples.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import type { Answer } from "../src/lib/ask-rpc.ts";
import { decodeBase58 } from "../src/lib/base58.ts";
import { firstOfHalf, placeOfRoot, prove, readAccounts } from "../src/lib/compressed.ts";
import { creature } from "../src/lib/creature.ts";

const { proof, waiting } = JSON.parse(readFileSync(new URL("../../packages/verify/fixtures/compressed-accounts.json", import.meta.url), "utf8"));
const { compressedAccount, poseidonProof, unverified } = proof;
const account = { ...compressedAccount, slotCreated: unverified.slotCreated, signature: unverified.signature };
const [ROOTS, LEAVES] = [1_286_016, 47_160];

/** The first bytes of an account: numbers at their places. */
function head(size: number, numbers: Record<number, number>): Uint8Array {
  const bytes = new Uint8Array(size);
  for (const [at, number] of Object.entries(numbers)) new DataView(bytes.buffer).setBigUint64(Number(at), BigInt(number), true);
  return bytes;
}
const TREE = head(384, { 224: 26, 304: 1400, 336: 2400 });
const QUEUE = head(464, { 360: 960_000, 456: 945_000 });

/** A node that knows these two accounts. `chain` is what stands on the chain where the proof says. */
const node = (chain: { root?: Uint8Array; leaf?: Uint8Array } = {}) => async (method: string, params: unknown): Promise<Answer> => {
  const said = (result: unknown, problem: string | null = null) => ({ ms: 1, inside: 1, heads: [], text: "", size: 0, result, problem });
  const [first, how] = params as [string & { hash?: string }, { dataSlice: { offset: number; length: number } }];
  if (method === "getTokenSupply") return said({ value: { decimals: 6 } });
  if (method === "getAccountInfo") {
    const { offset, length } = how.dataSlice;
    let bytes = first === account.tree ? TREE : QUEUE;
    if (first === account.tree && offset) bytes = offset === ROOTS ? (chain.root ?? decodeBase58(poseidonProof.onchainRoot)) : new Uint8Array(length);
    if (first === waiting.queue && offset) {
      // The one that is looked for stands last, and the one before it is empty.
      bytes = new Uint8Array(length).fill(7);
      bytes.fill(0, length - 64, length - 32);
      if (offset + length === LEAVES + 32) bytes.set(chain.leaf ?? decodeBase58(waiting.hash), length - 32);
    }
    return said({ value: { data: [Buffer.from(bytes).toString("base64"), "base64"] } });
  }
  const isProof = method === "getCompressedAccountProof";
  if (first.hash === account.hash) return said({ value: isProof ? { hash: account.hash, proof: poseidonProof.siblings32B, root: poseidonProof.onchainRoot, rootSeq: unverified.rootSeq } : account });
  if (first.hash === waiting.hash) return said({ value: isProof ? { hash: waiting.hash, proof: [], root: null, rootSeq: null, queue: waiting.queue, queueOffset: LEAVES } : waiting });
  return said(undefined, "Our node does not know this compressed account.");
};

test("the way of a V1 account leads to the root that stands on the chain", async () => {
  const found = await prove(account.hash, node());
  assert.equal(found.holds, true);
  assert.equal(found.at, ROOTS);
  assert.equal(found.steps?.length, 26);
  assert.equal(found.steps?.at(-1)?.both, poseidonProof.onchainRoot);
  // The lowest bit of leaf 60,124,244 is 0, so the first one that joins stands to the right.
  assert.deepEqual([found.steps?.[0].left, found.steps?.[2].left], [false, true]);
  assert.equal(found.token?.amount, 5);
  assert.equal((await prove(account.hash, node({ root: new Uint8Array(32).fill(9) }))).holds, false);
});

test("a V2 account has no way to a root: it stands in the queue, behind those that came before it", async () => {
  const found = await prove(waiting.hash, node());
  assert.equal(found.holds, true);
  assert.equal(found.steps, undefined);
  assert.deepEqual([found.at, found.queue?.first, found.queue?.leaves.length], [LEAVES, waiting.leafIndex - 240, 241]);
  assert.deepEqual([found.queue?.leaves.at(-1), found.queue?.leaves.at(-2)], [waiting.hash, null]);
  assert.equal((await prove(waiting.hash, node({ leaf: new Uint8Array(32).fill(9) }))).holds, false);
});

test("a good proof of another account than the one that was asked for is refused", async () => {
  const honest = node();
  const liar = (method: string, params: unknown) => honest(method, method.startsWith("getCompressed") ? [{ hash: account.hash }] : params);
  for (const asked of [waiting.hash, waiting.address, account.owner]) await assert.rejects(prove(asked, liar), /another account/);
  assert.equal((await prove(account.hash, liar)).holds, true);
});

test("what the node says about an account it does not know is said as it is", async () => {
  await assert.rejects(prove("unknown", node()), /^Error: Our node does not know this compressed account\.$/);
});

test("the places of the roots and of the two halves of a queue, as they are on the chain", () => {
  // The largest tree on 30 December 2026, whose root our node read at this byte.
  assert.equal(placeOfRoot(TREE, 60_405_251), 1_287_648);
  assert.deepEqual([firstOfHalf(QUEUE, 961_456), firstOfHalf(QUEUE, 959_999)], [960_000, 945_000]);
});

test("accounts are only shown once the node can read them", () => {
  const newest = [{ hash: account.hash, owner: account.owner, tree: account.tree, slot: 7 }];
  assert.deepEqual(readAccounts({ compressedAccounts: { readable: true, sinceSlot: 5, made: 3, spent: 1, newest } }), { since: 5, made: 3, spent: 1, newest });
  for (const nothing of [null, {}, { compressedAccounts: { readable: false, why: "Not yet." } }, { compressedAccounts: { readable: true, newest: [] } }]) assert.equal(readAccounts(nothing), null);
});

test("a hash has always the same face, and another one has another", () => {
  const face = creature(account.hash).split("\n");
  assert.deepEqual([face.length, ...new Set(face.map((row) => row.length))], [8, 7]);
  assert.ok(face.every((row) => row === [...row].reverse().join("")));
  assert.notEqual(creature(account.hash), creature(waiting.hash));
});
