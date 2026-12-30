// What /verify-rpc asks our node, checks in the browser and forges. It draws nothing. The check is the one of our package:
// verify-package.ts is packages/verify/index.ts, word for word.

import { askRpc } from "./ask-rpc.ts";
import { atNode } from "./door.ts";
import { programLabel } from "./explorer-read.ts";
import { count, short } from "./format.ts";
import {
  BLOOD_MAINNET_ATTESTATION_PUBKEY,
  type BloodProofBundle,
  type BloodProofVerificationResult,
  decodeBase58,
  decodeBase64,
  decodeHex,
  encodeBase58,
  encodeBase64,
  encodeHex,
  parseSolanaDataShred,
  parseSolanaTransaction,
  verifyBloodProof,
} from "./verify-package.ts";

export type Subject = "tx" | "account" | "block";
export type Outcome = "proven" | "refused" | "not proven" | "no answer";

/** One link of the chain, with what it hands on. `ok` is null if nobody has got as far as this one. */
export interface Step {
  id: string;
  name: string;
  ok: boolean | null;
  value: string;
}

export interface Answer {
  outcome: Outcome;
  subject: Subject;
  title: string;
  /** One sentence of at most twelve words. */
  why: string;
  /** What the proof is about, in words. */
  claim: Record<string, string>;
  /** In the order of the check. */
  steps: Step[];
  /** How long the check took in the browser. */
  ms: number;
}

export interface Asked {
  subject: Subject;
  query: string;
  /** As our node has given it out, or null and why there is none. */
  proof: BloodProofBundle | null;
  problem: string;
  /** Whose turn the slot was, by the schedule of our own node. */
  leader: string | null;
}

const PROOFS = "https://rpc.bloodclient.app/v1/proof";
/** The version of the proofs that this page reads. It stands in the address, so that no cache answers with an older one. */
const VERSION = "?v=3";
const PATIENCE = 8_000;

async function read(address: string): Promise<unknown> {
  const response = await fetch(address, { cache: "no-store", signal: AbortSignal.timeout(PATIENCE) });
  return response.ok ? response.json() : null;
}

/** What somebody has typed: the signature of a transaction, an address or a slot. */
function subjectOf(query: string): Subject | null {
  if (/^\d{1,12}$/.test(query)) return "block";
  if (query.length > 90) return null;
  try {
    const { length } = decodeBase58(query);
    return length === 64 ? "tx" : length === 32 ? "account" : null;
  } catch {
    return null;
  }
}

/** Some of the newest transactions, the oldest of them first: the proof of a block comes a moment after the block. */
async function recent(): Promise<string[]> {
  const { txs = [] } = ((await read("/api/explorer/overview")) ?? {}) as { txs?: { sig: string }[] };
  return txs.map(({ sig }) => sig).filter((sig) => subjectOf(sig) === "tx").reverse().slice(0, 3);
}

async function leaderOf(slot: unknown): Promise<string | null> {
  const { result } = await askRpc("getSlotLeaders", [Number(slot), 1]);
  const leader: unknown = Array.isArray(result) ? result[0] : null;
  return typeof leader === "string" && subjectOf(leader) === "account" ? leader : null;
}

const MISSING: Record<Subject, string> = {
  tx: "We have no proof of it, only of the last two hours.",
  account: "Our node has no answer about this address right now.",
  block: "We have no proof of it, only of the last two hours.",
};

/** Asks our node for the proof of a transaction, an address or a slot, and without any of them for that of a recent transaction. */
export async function ask(query = ""): Promise<Asked> {
  const typed = query.trim();
  const subject = typed ? subjectOf(typed) : "tx";
  const nothing = { subject: subject ?? "tx", query: typed, proof: null, leader: null };
  if (!subject) return { ...nothing, problem: "That is no signature, no address and no slot." };
  try {
    for (const name of typed ? [typed] : await recent()) {
      const proof = (await read(atNode(`${PROOFS}/${subject}/${name}${VERSION}`))) as BloodProofBundle | null;
      if (proof?.kind !== subject) continue;
      const leader = await leaderOf(subject === "account" ? proof.l1BlockAnchor?.slot : proof.slot);
      return { subject, query: name, proof, leader, problem: "" };
    }
    return { ...nothing, problem: typed ? MISSING[subject] : "Our node has no recent transaction right now." };
  } catch {
    return { ...nothing, problem: "Our node cannot be reached right now." };
  }
}

const STEPS: Record<Subject, readonly [id: string, name: string][]> = {
  tx: [["seal", "Leader's seal"], ["end", "Blockhash"], ["block", "Block"], ["shreds", "Shreds"], ["place", "Its place"], ["signers", "Its signers"]],
  account: [["balance", "Balance and owner"], ["receipt", "Receipt"], ["key", "Our signature"], ["block", "Block"], ["seal", "Leader's seal"]],
  block: [["seal", "Leader's seal"], ["end", "Blockhash"], ["block", "Block"]],
};

/** The step that each check of the package belongs to, and what it means if it fails. */
const CHECKS: Record<string, readonly [step: string, why: string]> = {
  leader_fec_seal: ["seal", "This is not the seal of the leader."],
  trusted_leader_authority: ["seal", "It is not the leader of this slot who sealed it."],
  shred_leaf_commitment: ["end", "The end of the block is missing."],
  shred_leaf_merkle: ["end", "The end that it shows is from another block."],
  blockhash_commitment: ["end", "The block ends with another blockhash."],
  block_end: ["end", "The block does not end there."],
  shred_header_slot: ["block", "The block is from another slot."],
  block_id_merkle_branch: ["block", "The path does not lead to this block."],
  l1_block_anchor: ["block", "The receipt comes without its block."],
  l1_block_anchor_binding: ["block", "The receipt names another block."],
  entry_shreds: ["shreds", "The shreds do not belong together."],
  entry_sets_in_block: ["shreds", "The shreds are from another block."],
  entry_batch_start: ["place", "The start of the entries is missing."],
  transaction_in_entries: ["place", "The block has no such transaction."],
  transaction_signatures: ["signers", "Its signers have not signed this."],
  account_commitment_v2: ["balance", "Our node has signed something else."],
  receipt_payload_v2: ["receipt", "The receipt does not fit what our node signed."],
  attestation_receipt: ["key", "This is not our node's signature."],
  trusted_attestation_authority: ["key", "Another key has signed it, not that of our node."],
};
/** The checks of the block behind a receipt have their names behind this. */
const ANCHOR = "l1BlockAnchor.";
/** What cannot hold while nobody can say who leads the slot. */
const NEEDS_LEADER = ["trusted_leader_authority", `${ANCHOR}trusted_leader_authority`, "l1_block_anchor_binding"];

/** The step that shows what the proof is about. */
const ABOUT: Record<Subject, string> = { tx: "place", account: "balance", block: "block" };

/** The step that a check counts for. One that stands in no list is about the proof as a whole. */
function stepOf(subject: Subject, check: string): string {
  if (check.startsWith(ANCHOR)) return CHECKS[check.slice(ANCHOR.length)]?.[0] === "seal" ? "seal" : "block";
  return CHECKS[check]?.[0] ?? STEPS[subject][0][0];
}

/** Whether the proof is about what was asked for. A good one of something else is no answer. */
function isAnswer({ subject, query }: Asked, proof: BloodProofBundle): boolean {
  if (subject === "block") return Number(proof.slot) === Number(query);
  return (subject === "tx" ? proof.txSignature : proof.pubkey) === query;
}

const PROVEN: Record<Subject, readonly [title: string, why: string]> = {
  tx: ["In the block", "It is in this block. Whether it worked is another question."],
  account: ["Signed by our node", "This is word for word what our node has signed."],
  block: ["Sealed by its leader", "The leader of this slot has sealed this block."],
};
const OLD: Record<Subject, string> = {
  tx: "An old proof. It does not show where the transaction stands.",
  account: "The block that the receipt names has an old proof.",
  block: "An old proof. It does not show where the block ends.",
};

/** The transaction as the proof shows it, if there is one that can be read. */
function shownIn({ transaction }: BloodProofBundle) {
  try {
    return parseSolanaTransaction(transaction instanceof Uint8Array ? transaction : decodeBase64(transaction ?? ""));
  } catch {
    return null;
  }
}

const brief = (name: unknown) => (typeof name === "string" ? short(name, 4) : "");
const sol = (lamports: unknown) => `${(Number(lamports) / 1e9).toLocaleString("en-US", { maximumFractionDigits: 4 })} SOL`;

function claimOf(subject: Subject, proof: BloodProofBundle): Record<string, string> {
  const Slot = count(Number(proof.slot));
  if (subject === "block") return { Slot, Blockhash: brief(proof.lastBlockhash), Leader: brief(proof.leader) };
  if (subject === "account") {
    const owner = typeof proof.owner === "string" ? (programLabel(proof.owner) ?? brief(proof.owner)) : "Nobody";
    return { Balance: sol(proof.lamports), Owner: owner, Slot };
  }
  const shown = shownIn(proof);
  return { Transaction: brief(proof.txSignature), ...(shown && { "Paid by": brief(encodeBase58(shown.signers[0])) }), Slot };
}

/** What each step hands on. */
function valuesOf(proof: BloodProofBundle, { checks, transaction }: BloodProofVerificationResult): Record<string, string> {
  const block = proof.l1BlockAnchor ?? proof;
  const shreds = proof.entryShreds;
  return {
    seal: brief(block.leader),
    end: brief(block.lastBlockhash),
    block: count(Number(block.slot)),
    shreds: Array.isArray(shreds) ? `${count(shreds.length)} ${shreds.length === 1 ? "shred" : "shreds"}` : "",
    place: transaction ? `entry ${transaction.entry}, place ${transaction.place}` : "",
    signers: brief(checks.find(({ name }) => name === "transaction_signatures")?.computed),
    balance: sol(proof.lamports),
    receipt: brief(proof.receipt?.payloadHash),
    key: brief(proof.receipt?.attestationPubkey),
  };
}

/** The older browsers cannot check the signatures that Solana uses. That is no fault of the proof. */
async function isTooOld(): Promise<boolean> {
  try {
    await crypto.subtle.importKey("raw", Uint8Array.from(decodeBase58(BLOOD_MAINNET_ATTESTATION_PUBKEY)), "Ed25519", false, ["verify"]);
    return false;
  } catch {
    return true;
  }
}

/** Checks a proof in the browser. Only the leader of its slot counts, and only the key of our node. */
export async function check(asked: Asked, ourKey = BLOOD_MAINNET_ATTESTATION_PUBKEY): Promise<Answer> {
  const { subject, proof, problem, leader } = asked;
  if (!proof) return { outcome: "no answer", subject, title: "No answer", why: problem, claim: {}, steps: [], ms: 0 };
  const claim = claimOf(subject, proof);
  if (await isTooOld()) {
    const steps = STEPS[subject].map(([id, name]) => ({ id, name, ok: null, value: "" }));
    return { outcome: "not proven", subject, title: "Not proven", why: "This browser is too old to check these signatures.", claim, steps, ms: 0 };
  }

  const result = await verifyBloodProof(proof, { trustedLeaders: leader ? [leader] : undefined, trustedAttestationPubkeys: [ourKey] });
  const checks = result.checks.map(({ name, ok }) => ({
    ok,
    open: !leader && NEEDS_LEADER.includes(name),
    step: stepOf(subject, name),
    why: CHECKS[name.replace(ANCHOR, "")]?.[1] ?? "This proof does not add up.",
  }));
  if (!isAnswer(asked, proof)) checks.push({ ok: false, open: false, step: ABOUT[subject], why: "This is the proof of something else." });
  const old = result.trustLevel === "not_proven";
  const wrong = old ? [] : checks.filter(({ ok, open }) => !ok && !open);

  const values = valuesOf(proof, result);
  const steps = STEPS[subject].map(([id, name]): Step => {
    const own = checks.filter(({ step }) => step === id);
    const holds = own.length > 0 && own.every(({ ok }) => ok);
    return { id, name, ok: holds || (own.some((one) => wrong.includes(one)) ? false : null), value: values[id] };
  });
  const said = { subject, claim, steps, ms: result.totalMs };

  if (old) return { outcome: "not proven", title: "Not proven", why: OLD[subject], ...said };
  if (wrong.length) return { outcome: "refused", title: "Refused", why: wrong[0].why, ...said };
  if (!result.valid) return { outcome: "not proven", title: "Not proven", why: "Nobody can say right now who leads this slot.", ...said };
  const [title, why] = PROVEN[subject];
  // Our node says in the receipt itself when it has missed something about the account.
  const doubt = subject === "account" && (!proof.sure || proof.stale);
  return { outcome: "proven", title, why: doubt ? "Our node has signed it, but is not sure of it." : why, ...said };
}

/** The same name with one bit of it turned over. */
function bent(name: unknown): string {
  const bytes = decodeBase58(String(name));
  bytes[7] ^= 1;
  return encodeBase58(bytes);
}

/** One way to lie about a proof. */
interface Kind {
  id: string;
  name: string;
  lie: (proof: BloodProofBundle) => void;
}

const fakeSeal: Kind = { id: "seal", name: "Fake the seal", lie: (proof) => void (proof.fecSeal = bent(proof.fecSeal)) };
const otherSlot: Kind = { id: "slot", name: "Change the slot", lie: (proof) => void (proof.slot = Number(proof.slot) + 1) };

export const KINDS: Record<Subject, readonly Kind[]> = {
  tx: [
    {
      id: "memo",
      name: "Hide it in a memo",
      // Any 64 bytes from inside of the transaction, called its signature.
      lie: (proof) => {
        const { bytes } = shownIn(proof)!;
        const at = (bytes.length - 64) >> 1;
        proof.txSignature = encodeBase58(bytes.subarray(at, at + 64));
      },
    },
    {
      id: "payer",
      name: "Change who paid",
      lie: (proof) => {
        const { bytes, signers } = shownIn(proof)!;
        signers[0][7] ^= 1;
        proof.transaction = encodeBase64(bytes);
      },
    },
    {
      id: "start",
      name: "Hide the start",
      // Without the shred that ends the entries before, nobody can see where those of the transaction begin.
      lie: (proof) => {
        const [before, ...rest] = proof.entryShreds as string[];
        const setOf = (shred: string) => parseSolanaDataShred(decodeBase64(shred)).fecSetIndex;
        if (rest.length && setOf(before) !== setOf(rest[0])) proof.entrySets = proof.entrySets!.slice(1);
        proof.entryShreds = rest;
      },
    },
    fakeSeal,
  ],
  account: [
    { id: "balance", name: "Change the balance", lie: (proof) => void (proof.lamports = String(BigInt(proof.lamports!) + 10_000_000_000_000n)) },
    { id: "owner", name: "Change the owner", lie: (proof) => void (proof.owner = bent(proof.owner ?? BLOOD_MAINNET_ATTESTATION_PUBKEY)) },
    otherSlot,
    { id: "key", name: "Fake our signature", lie: ({ receipt }) => void (receipt!.signature = bent(receipt!.signature)) },
  ],
  block: [
    { id: "blockhash", name: "Change the blockhash", lie: (proof) => void (proof.lastBlockhash = bent(proof.lastBlockhash)) },
    otherSlot,
    {
      id: "path",
      name: "Bend the path",
      lie: (proof) => {
        const branch = proof.blockIdBranch as { siblingHex: string; isRight: boolean }[];
        const sibling = decodeHex(branch[0].siblingHex);
        sibling[7] ^= 1;
        proof.blockIdBranch = [{ ...branch[0], sibling: encodeBase58(sibling), siblingHex: encodeHex(sibling) }, ...branch.slice(1)];
      },
    },
    fakeSeal,
  ],
};

/** What somebody between our node and the visitor would hand on: the same proof with a lie in it. */
export function forge(asked: Asked, kind: string): Asked {
  const proof = structuredClone(asked.proof);
  try {
    if (proof) KINDS[asked.subject].find(({ id }) => id === kind)?.lie(proof);
  } catch {
    // An old proof has no place for this lie, and it proves nothing without one, too.
  }
  return { ...asked, proof };
}

export const CODE = `import { verifyBloodProof } from "@bloodclient/verify";

const rpc = "https://rpc.bloodclient.app";
const get = (path) => fetch(rpc + path).then((r) => r.json());
const ask = (method, params) =>
  fetch(rpc, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })
    .then((r) => r.json())
    .then((answer) => answer.result);

// A transaction of the newest block
const { slot } = await get("/v1/proof/block/latest");
const { signatures } = await ask("getBlock", [slot, { transactionDetails: "signatures", maxSupportedTransactionVersion: 1 }]);
const proof = await get(\`/v1/proof/tx/\${signatures[0]}?v=3\`);

// Whose turn was it? Better ask somebody who is not us.
const trustedLeaders = await ask("getSlotLeaders", [slot, 1]);

const { valid, transaction } = await verifyBloodProof(proof, { trustedLeaders });
console.log(valid && transaction.signature === signatures[0] ? "It is in the block." : "Not shown.");`;
