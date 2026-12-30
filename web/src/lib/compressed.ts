// The compressed accounts of Light: the newest that our node has seen made, and the proof that one of them is there. The
// browser computes it itself from what the account holds, up to 32 bytes that stand in an account on the chain.

import type { Answer } from "./ask-rpc.ts";
import { base58, decodeBase58 } from "./base58.ts";
import { atNode } from "./door.ts";

type Ask = (method: string, params: unknown) => Promise<Answer>;

/** Light's program for tokens. */
export const TOKENS = "cTokenmWW8bLPjZEBAUgYy3zKxQZW6VKi7bqNFEVv3m";
/** What a leaf holds once its account is spent. */
const NOTHING = "1".repeat(32);
/** So many leaves before the one that is looked for are shown. */
const BEFORE = 240;

export type Fresh = { hash: string; owner: string; tree: string; slot: number };
/** The newest accounts, and how many our node has seen made and spent since the block `since`. */
export type Accounts = { since: number; made: number; spent: number; newest: Fresh[] };

/** What our node says about Light's trees and accounts, or null if it does not answer. */
export const askStatus = (): Promise<unknown> => fetch(atNode("https://rpc.bloodclient.app/v1/zk/status"), { cache: "no-store", signal: AbortSignal.timeout(4_000) }).then((r) => (r.ok ? r.json() : null)).catch(() => null);

/** What it knows about the accounts, or null as long as it cannot read any. */
export function readAccounts(status: unknown): Accounts | null {
  const told = (status as { compressedAccounts?: Record<string, unknown> } | null)?.compressedAccounts;
  if (told?.readable !== true || !Array.isArray(told.newest) || !told.newest.length) return null;
  return { since: Number(told.sinceSlot) || 0, made: Number(told.made) || 0, spent: Number(told.spent) || 0, newest: told.newest as Fresh[] };
}

/** An account as `getCompressedAccount` tells it. */
export type Account = {
  hash: string;
  owner: string;
  address: string | null;
  tree: string;
  leafIndex: number;
  lamports: number;
  data: { data: string; dataHash: string; discriminatorHex: string } | null;
  slotCreated: number;
  signature: string;
};
/** The same account as `getCompressedAccountProof` tells it: with a way to the root, or with its place in a queue. */
type Told = { hash: string; proof: string[]; root: string | null; rootSeq: number | null; queue?: string; queueOffset?: number };

/** One step up: the hash that joins, whether it stands to the left, and the hash of the two. */
export type Step = { beside: string; left: boolean; both: string };
/** `holds` says whether what the browser computed stands at the byte `at` of the account of the tree or the queue. */
export type Found = {
  account: Account;
  token?: { mint: string; amount: number };
  holds: boolean;
  at: number;
  /** Milliseconds that the hashes took. */
  ms: number;
  /** In a V1 tree the way up to the root. */
  steps?: Step[];
  /** In a V2 tree the leaves up to it in the queue, and the number of the first one. Null where the account is spent. */
  queue?: { address: string; first: number; leaves: (string | null)[] };
};

/** A piece of an account on the chain. */
async function piece(ask: Ask, address: string, offset: number, length: number): Promise<Uint8Array> {
  const answer = await ask("getAccountInfo", [address, { encoding: "base64", dataSlice: { offset, length } }]);
  const data = (answer.result as { value: { data: [string] } | null } | undefined)?.value?.data[0];
  if (data === undefined) throw new Error(answer.problem ?? "Our node does not have the account of this tree.");
  return Uint8Array.from(atob(data), (letter) => letter.charCodeAt(0));
}

/** Where a root stands in the account of its tree. The head tells how high the tree is and how many changes stand before
 *  the roots, and those go round in a ring. */
export function placeOfRoot(head: Uint8Array, rootSeq: number): number {
  const read = (at: number) => Number(new DataView(head.buffer, head.byteOffset).getBigUint64(at, true));
  const [height, changes, roots] = [read(224), read(304), read(336)];
  return 384 + 32 * height + changes * (Math.ceil((33 * height) / 8) * 8 + 8) + 32 * (rootSeq % roots);
}

/** A queue has two halves that are filled in turn. This is the number of the first leaf in the half where `leaf` stands. */
export function firstOfHalf(head: Uint8Array, leaf: number): number {
  const view = new DataView(head.buffer, head.byteOffset);
  return Math.max(...[360, 456].map((at) => Number(view.getBigUint64(at, true))).filter((first) => first <= leaf));
}

/** Looks an account up by its hash or address and proves it. If that cannot be done the error says why. */
export async function prove(text: string, ask: Ask): Promise<Found> {
  let answer = await ask("getCompressedAccountProof", [{ hash: text }]);
  if (answer.problem) {
    const other = await ask("getCompressedAccountProof", [{ address: text }]);
    if (other.problem) throw new Error(answer.problem);
    answer = other;
  }
  const { hash, proof, root, rootSeq, queue, queueOffset } = (answer.result as { value: Told }).value;
  const known = await ask("getCompressedAccount", [{ hash }]);
  const account = (known.result as { value: Account | null } | undefined)?.value;
  if (!account) throw new Error(known.problem ?? "This account has been spent.");

  const [{ computeCompressedAccountHash, poseidonHash }, token] = await Promise.all([import("./verify-package.ts"), tokenOf(account, ask)]);
  const started = performance.now();
  let at = computeCompressedAccountHash({ ...account, lamports: String(account.lamports) }, queue !== undefined);
  // The node chooses what it answers with. A good proof of something else is no answer, and the address is a part of the hash.
  if (base58(at) !== text && account.address !== text) throw new Error("Our node has answered with another account.");
  if (queue !== undefined && queueOffset !== undefined) {
    const ms = performance.now() - started;
    const before = Math.min(BEFORE, account.leafIndex - firstOfHalf(await piece(ask, queue, 0, 464), account.leafIndex));
    const bytes = await piece(ask, queue, queueOffset - 32 * before, 32 * (before + 1));
    const leaves = Array.from({ length: before + 1 }, (_, i) => base58(bytes.subarray(32 * i, 32 * i + 32))).map((leaf) => (leaf === NOTHING ? null : leaf));
    return { account, token, ms, at: queueOffset, holds: leaves[before] === base58(at), queue: { address: queue, first: account.leafIndex - before, leaves } };
  }
  const isLeaf = base58(at) === hash;
  const steps = proof.map((beside, level): Step => {
    const [other, left] = [decodeBase58(beside), ((account.leafIndex >>> level) & 1) === 1];
    at = left ? poseidonHash(other, at) : poseidonHash(at, other);
    return { beside, left, both: base58(at) };
  });
  const ms = performance.now() - started;
  const place = placeOfRoot(await piece(ask, account.tree, 0, 384), rootSeq ?? 0);
  const stands = base58(await piece(ask, account.tree, place, 32));
  return { account, token, ms, at: place, steps, holds: isLeaf && steps.at(-1)?.both === root && stands === root };
}

/** The coin and the amount in an account of Light's tokens: 32 bytes for its mint, 32 for who has it, 8 for how much. */
async function tokenOf({ owner, data }: Account, ask: Ask): Promise<Found["token"]> {
  if (owner !== TOKENS || !data) return undefined;
  const bytes = Uint8Array.from(atob(data.data), (letter) => letter.charCodeAt(0));
  if (bytes.length < 72) return undefined;
  const mint = base58(bytes.subarray(0, 32));
  const supply = (await ask("getTokenSupply", [mint])).result as { value: { decimals: number } } | undefined;
  return supply && { mint, amount: Number(new DataView(bytes.buffer).getBigUint64(64, true)) / 10 ** supply.value.decimals };
}
