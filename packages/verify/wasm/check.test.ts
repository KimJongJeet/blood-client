// The checks in wasm against the ones in TypeScript, on a proof that the node served. See build.sh.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { decodeBase58, decodeHex, parseSolanaDataShred, shredLeafHash, verifyBlockIdBranch, verifyLeaderFecSeal } from "../index.ts";

const { block } = JSON.parse(readFileSync(new URL("../fixtures/served-proofs.json", import.meta.url), "utf8"));
const wasm = await WebAssembly.instantiate(readFileSync(process.env.PROOF_WASM!));
const blood = wasm.instance.exports as Record<string, (...args: number[]) => number> & { memory: WebAssembly.Memory };
blood.__wasm_call_ctors?.();

/** Calls a function of Blood. Each piece of bytes goes in as an address and a length. */
function call(name: string, ...args: (number | Uint8Array)[]): number {
  const lent: [number, number][] = [];
  const flat = args.flatMap((arg) => {
    if (typeof arg === "number") return [arg];
    const at = blood.blood_alloc(arg.length, 16) >>> 0;
    new Uint8Array(blood.memory.buffer, at, arg.length).set(arg);
    lent.push([at, arg.length]);
    return [at, arg.length];
  });
  const said = blood[name](...flat);
  for (const [at, length] of lent) blood.blood_free(at, length);
  return said;
}

const steps = (all: unknown[]) => Uint8Array.from(all.flatMap((one) => [...decodeHex(typeof one === "string" ? one : (one as { siblingHex: string }).siblingHex)]));
const bytes = (text: string, length: number) => (text.length === 2 * length ? decodeHex(text) : decodeBase58(text));

const leaf = block.shredLeaf;
const raw = decodeHex(leaf.shredBytesHex);
const proof = {
  leader: bytes(block.leader, 32),
  shred: raw.slice(0, 1203 - leaf.shredBranch20B.length * 20),
  place: leaf.shredIndexInSet as number,
  shredSteps: steps(leaf.shredBranch20B),
  root: bytes(leaf.fecRoot, 32),
  seal: bytes(leaf.fecSeal, 64),
  set: block.fecIndex as number,
  setSteps: steps(block.blockIdBranch),
  id: bytes(block.blockId, 32),
};
type Proof = typeof proof;

const inWasm = (p: Proof) => call("proof_block", p.leader, p.shred, p.place, p.shredSteps, p.root, p.seal, p.set, p.setSteps, p.id) === 1;
const split = (all: Uint8Array) => Array.from({ length: all.length / 20 }, (_, i) => all.slice(20 * i, 20 * i + 20));
async function inTypeScript(p: Proof): Promise<boolean> {
  const inSet = await verifyBlockIdBranch(await shredLeafHash(p.shred.slice(64)), p.place, split(p.shredSteps), p.root);
  const inBlock = await verifyBlockIdBranch(p.root, p.set, split(p.setSteps), p.id);
  return inSet.ok && inBlock.ok && (await verifyLeaderFecSeal(p.leader, p.root, p.seal)).ok;
}

test("a proof that the node served holds, in wasm as in TypeScript", async () => {
  assert.equal(parseSolanaDataShred(raw).slot, BigInt(block.slot));
  assert.equal(inWasm(proof), true);
  assert.equal(await inTypeScript(proof), true);
});

test("no proof with one bit or one place changed holds in either", async () => {
  let tried = 0;
  const refused = async (changed: Proof, what: string) => {
    assert.equal(inWasm(changed), false, `wasm: ${what}`);
    assert.equal(await inTypeScript(changed), false, `TypeScript: ${what}`);
    tried++;
  };
  for (const name of ["leader", "shred", "shredSteps", "root", "seal", "setSteps", "id"] as const) {
    // The first 64 bytes of a shred are its seal, which the leaf does not cover.
    const from = name === "shred" ? 64 : 0;
    for (let i = 0; i < 40; i++) {
      const changed = proof[name].slice();
      const at = from + Math.floor((i * (changed.length - from)) / 40);
      changed[at] ^= 1 << i % 8;
      await refused({ ...proof, [name]: changed }, `${name}, byte ${at}`);
    }
  }
  for (const bit of [1, 2, 4, 64, 1 << 30]) {
    await refused({ ...proof, place: proof.place ^ bit }, `place ^ ${bit}`);
    await refused({ ...proof, set: proof.set ^ bit }, `set ^ ${bit}`);
  }
  assert.equal(tried, 290);
});

test("wrong lengths are an answer and no trap", () => {
  for (const name of ["leader", "shredSteps", "root", "seal", "setSteps", "id"] as const) {
    for (const length of [0, 1, proof[name].length - 1]) assert.equal(inWasm({ ...proof, [name]: proof[name].slice(0, length) }), false, `${name}, ${length} bytes`);
  }
  for (const length of [0, 64, 65]) assert.equal(inWasm({ ...proof, shred: proof.shred.slice(0, length) }), false);
  assert.equal(inWasm(proof), true);
});
