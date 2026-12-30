# @bloodclient/verify

Zero-dependency TypeScript cryptographic verifier for Blood Client proofs across modern browsers and Node.js 22+/24+. Uses strictly WebCrypto (`crypto.subtle` SHA-256 + Ed25519), an embedded Base58/Hex/Base64 codec, and for the compressed accounts of Light its own Poseidon and Keccak-256, which WebCrypto does not have.

It is not on npm. It is one file: copy `index.ts` (Node.js runs it as it is from 22.18 on), or build it with `npm --prefix packages/verify run build`. The examples below import the copy.

## What a Proof Shows, and What It Does Not

| Proof | Shown, once it is valid and the right authority is pinned | Not shown |
| --- | --- | --- |
| `block`, `blockhash` | This leader has sealed a block for this slot, and it ends with this blockhash. | That the cluster has kept the block. The `blockId` is the root that the sealed FEC sets lead to with the branches in the proof. The leader does not sign it, only a finality certificate of the cluster does, and the proof carries none. |
| `tx`, `transaction` | This transaction, byte for byte and signed by its signers, is **in the block** that this leader has sealed for this slot. | **That it succeeded.** Failed transactions are in blocks too. Ask for its result, for example with `getTransaction`. And again: that the cluster has kept the block. |
| `compressed_account` | This account of Light stood in this leaf of this state tree when the tree had the pinned root: its owner, lamports, address, and its data. | **That it is still there.** A spent account stays in its leaf for a while, and the root may be an older one of the tree. Nor at which slot the tree had this root: `unverified.slot` is our word. |
| `account` | Our node has signed exactly this answer, so it cannot be denied later. | That the answer is right. It is the word of our node, not a proof out of the chain. |

**And is it the answer to your question?** The server chooses which proof it sends, and a valid one of another account is as valid as that of yours. So name what you have asked for in `options.expected`. Then a proof of anything else is refused.

## Official Mainnet Attestation Public Key

Pin Blood Client's official Mainnet Ed25519 attestation public key for all Tier-2 (`FRAUD_PROVABLE_ATTESTATION`) account receipts:

```ts
import { BLOOD_MAINNET_ATTESTATION_PUBKEY } from "./index.ts";

// Official Mainnet Ed25519 attestation key:
// 5WyFkG44zGTj5GjZbAoiKuTcDvAjuLZ78Jgmay9sKvcm
console.log(BLOOD_MAINNET_ATTESTATION_PUBKEY);
```

| Authority | Value |
| --- | --- |
| Official Mainnet Attestation Pubkey (Ed25519) | `5WyFkG44zGTj5GjZbAoiKuTcDvAjuLZ78Jgmay9sKvcm` |
| Account State Commitment Domain | `BLOOD_ACCOUNT_STATE_V2` |
| Account Receipt Domain | `BLOOD_PROOF_RECEIPT_V2` |
| Shred Leaf / Node Domains | `\x00SOLANA_MERKLE_SHREDS_LEAF`, `\x01SOLANA_MERKLE_SHREDS_NODE` |

## Fail-Closed Security Model (V2 Full-Field Binding)

`verifyBloodProof(proof, options)` is **strictly fail-closed by default**:

1. **Mandatory Authority Pinning:**
   - **Tier-1 `block` / `blockhash` / `tx` / `transaction` proofs:** Pin `options.trustedLeaders`. Best is the one leader of the slot, from a leader schedule that you did not get from us (your own node, `solana leader-schedule`). With the validator roster of `/v1/proof/epoch` you take our word for who the validators are, and any of them passes as the leader of any slot. Unpinned or mismatched leaders fail with `UNTRUSTED_SIGNER` and `trustLevel: "untrusted_rejected"`.
   - **Tier-2 `account` receipts:** Pin `options.trustedAttestationPubkeys` (e.g. `[BLOOD_MAINNET_ATTESTATION_PUBKEY]`). Unpinned or mismatched signers fail with `UNTRUSTED_SIGNER`.
   - **Tier-1 `compressed_account` proofs:** Pin `options.trustedOnchainRoots`. `readStateTreeRoots(account)` reads all the roots that a state tree remembers out of its account, and refuses an account that is not a tree of Light's own. Ask somebody else than us for that account, or you take our word for the root.
   - **Optional Epoch Root Pinning:** Pass `options.trustedEpochValidatorSetRoot` to verify `epochValidatorSetRoot` and optional `epochInclusionProof`.
   - **Local Harnesses Only:** Pass `{ allowUntrustedSelfSigned: true }` to verify ephemeral self-signed fixtures; `trustLevel` is always `"untrusted_self_signed"`.
2. **What You Have Asked For (`options.expected`):**
   - `{ pubkey }` for an account, and `{ pubkey, maxAgeMs }` if its receipt has to be fresh. `{ signature }` for a transaction. `{ hash }` or `{ address }` for a compressed account. `{ slot }`, `{ blockId }` or `{ blockhash }` for a block.
   - All that you name has to be in the proof and the same there. Whatever is another one, is missing, empty or misspelled makes it `valid: false`, with `NOT_THE_ANSWER` in the check that failed.
   - Without `expected` nothing is compared.
3. **Full-Field Account V2 Reconstruction (`BLOOD_ACCOUNT_STATE_V2` + `BLOOD_PROOF_RECEIPT_V2`):**
   - Never trusts `receipt.payloadHash` or `accountHash` on faith.
   - Rebuilds `accountHash` from `pubkey`, `slot`, `exists`, `accountSlot`, `lamports`, `owner`, `executable`, `rentEpoch`, `space`, `dataSha256`, `sure`, and `stale`, and asserts exact equality against `proof.accountHash`.
   - Rebuilds `payloadHash = SHA-256(BLOOD_PROOF_RECEIPT_V2 || ...)` from `pubkey`, `slot`, `accountHash`, `sure`, `stale`, `anchorSlot`, `anchorBlockId`, `anchorBankHash`, `lastWriteSig`, and `receipt.timestampMs`, and verifies the pinned Ed25519 signature over the **rebuilt** digest.
   - Mutating any user-visible account field (such as `lamports`, `owner`, `slot`, `sure`, `stale`, `rentEpoch`, `space`, `dataSha256`, `lastWriteSig`, or `timestampMs`) causes immediate rejection (`valid: false`).
4. **Mandatory Authenticated Solana Shreds (`proofVersion: 3`):**
   - Every shred is a whole one of 1203 bytes. It is refused if a validator would refuse it, its own Merkle branch leads to the root of its FEC set, and the leader's Ed25519 seal over this root is checked. Its slot, its index and where a batch or the block ends are read out of its header, which the tree covers.
   - **Block proofs REQUIRE `shredLeaf` and `lastShred`** (missing ones fail closed with `MISSING_SHRED_LEAF` / `MISSING_LAST_SHRED`), the first and the last data shred of the last FEC set. The last one has to say that the block ends with it, the first one has to hold nothing but the closing tick: one entry with one hash and no transactions. This hash is the `lastBlockhash`. `fecRoot` + `blockIdBranch` lead to the `blockId`.
   - **Transaction proofs REQUIRE `transaction`, `entryShreds` and `entrySets` on top** (without shreds they fail closed with `MISSING_ENTRY_SHREDS`). `entryShreds` are the shred that ends the entry batch before (`BATCH_START_NOT_SHOWN` if it does not) and, without a gap, those of the batch up to the last byte of the transaction. The verifier reads the entries from the first byte of the batch, transaction by transaction and never beyond their counts, until it comes to the one whose first signature is `txSignature` (`NOT_IN_ENTRIES` if there is none). It has to be `transaction` byte for byte, and every signature in it has to be that of its signer over this very message. `entrySets` hold the branch of each FEC set up to the same `blockId`.
   - **Proofs of version 2 are refused with `trustLevel: "not_proven"`.** They carried only the shred with the 64 bytes of the signature and said where to look. Anybody can write 64 bytes into a memo, so that showed nothing.
5. **Compressed Accounts of Light (`proofVersion: 1`):**
   - Nothing that the proof says about hashes is taken on faith. The data give the `dataHash`, all that the account holds gives the leaf, and the leaf with the 26 nodes beside its way gives the root (Poseidon over BN254; the verifier draws the constants itself).
   - Every program hashes its data itself. The verifier knows SHA-256 with a first byte of 0, which nearly all of them use, and the compressed tokens of Light. If the data do not give the hash in either way, the verdict is `"not_proven"`. Without `compressedAccount.data.data` the rest can be proven, and the check says that the data were not shown.
   - Trees that are filled in batches (V2) have no way to a root for a new account: its hash stands in a queue first. Our RPC names the account of the queue and the place in it. Read the 32 bytes there and compare them with `computeCompressedAccountHash(account, true)`.
6. **Strict Top-Level Field Binding:**
   - Every top-level field outside `"unverified"` MUST be cryptographically verified. Decorative or informational metadata (human notes, node self-check flags, `parentSlot`, `txIndex`, `txHash`, `blockTime`, `fee`, `bankHash`, `shredCount`) lives strictly inside `"unverified"`. Any unknown top-level field outside `"unverified"` fails closed with `UNKNOWN_UNSIGNED_FIELD`.

### `trustLevel` Values

| `trustLevel` | Meaning |
| --- | --- |
| `"trusted_pinned"` | Every cryptographic check passed AND every signer matched a caller-pinned authority. |
| `"untrusted_self_signed"` | Math verified under explicit `allowUntrustedSelfSigned: true` without pinned authority trust. |
| `"not_proven"` | It does not show what it claims, whatever is in it: a block or transaction proof of version 2, or a receipt whose only fault is that its anchor is one (`valid: false`). Ask for a new one. Also a compressed account whose data do not give their hash. |
| `"untrusted_rejected"` | Missing/mismatched authority pin (`UNTRUSTED_SIGNER`), a proof of something else than you have asked for (`NOT_THE_ANSWER`), missing shred leaf, tampered field, unknown unsigned field, or invalid signature (`valid: false`). |

## Cryptographic Honesty Model

1. **Tier 1 (`L1_CRYPTOGRAPHIC_PROOF`)** — Checked against the seals of the pinned Solana leaders, in authenticated raw Merkle data shreds and 20-byte-truncated SHA-256 `block_id` branches. It is as good as your pin: with a leader schedule from somebody else, nothing in it is our word.
2. **Tier 1 (`L1_POSEIDON_MERKLE_PROOF`)** — Compressed accounts of Light, computed from their data up to a root of their state tree. It is as good as your pin too: with the account of the tree from somebody else, nothing in it is our word.
3. **Tier 2 (`FRAUD_PROVABLE_ATTESTATION`)** — Raw L1 Solana account reads (`getAccountInfo`, `getBalance`). Solana's SIMD-0215 `AccountsLtHash` is a flat 2,048-byte additive homomorphic lattice hash without sublinear `O(log N)` inclusion proofs. Blood commits every account field into `BLOOD_ACCOUNT_STATE_V2` and signs `BLOOD_PROOF_RECEIPT_V2` with its pinned Ed25519 attestation key (`5WyFkG44zGTj5GjZbAoiKuTcDvAjuLZ78Jgmay9sKvcm`), anchored to a Tier-1 L1 block proof. The anchor shows the block, not that the account is in it.

## Quick Start

### Tier-1 Transaction Proof (with the Pinned Leader of the Slot)

```ts
import { verifyBloodProof } from "./index.ts";

const signature = "the signature that you want to look up";
// With the version in the address, no cache on the way answers with a proof of an older form.
const proof = await fetch(`https://node.bloodclient.app/state/v1/proof/tx/${signature}?v=3`).then((r) => r.json());

// Whose turn was this slot? Ask somebody who is not us, for example your own node.
const leader = await fetch("http://localhost:8899", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getSlotLeaders", params: [proof.slot, 1] }),
})
  .then((r) => r.json())
  .then((answer) => answer.result[0]);

const verdict = await verifyBloodProof(proof, { trustedLeaders: [leader], expected: { signature } });

if (!verdict.valid) throw new Error(`Not shown to be in the block (${verdict.trustLevel})`);
// It is in the block. Whether it succeeded is another question.
console.log(verdict.transaction?.bytes);
```

### Tier-1 Block Proof (with the Validator Roster)

```ts
import { verifyBloodProof } from "./index.ts";

// This takes our word for who the validators are.
const epoch = await fetch("https://node.bloodclient.app/state/v1/proof/epoch").then((r) => r.json());
const trustedLeaders = (epoch.validators ?? []).map((v: { nodePubkey: string }) => v.nodePubkey);

const proof = await fetch("https://node.bloodclient.app/state/v1/proof/block/latest").then((r) => r.json());
const verdict = await verifyBloodProof(proof, { trustedLeaders });

if (!verdict.valid || verdict.trustLevel !== "trusted_pinned") {
  throw new Error(`Rejected block proof (${verdict.trustLevel})`);
}
```

### Tier-1 Compressed Account (with the Roots of Its Tree)

```ts
import { readStateTreeRoots, verifyBloodProof } from "./index.ts";

async function ask(rpc: string, method: string, params: unknown[]) {
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method, params });
  const answer = await fetch(rpc, { method: "POST", headers: { "content-type": "application/json" }, body });
  const { result, error } = await answer.json();
  if (error) throw new Error(error.message);
  return result;
}

const hash = "the hash of the compressed account that you want to look up";
const proof = await ask("https://node.bloodclient.app/state/rpc", "blood_getProof", [
  { type: "compressedAccount", hash },
]);

// Which roots does its tree have? Ask somebody who is not us, for example your own node.
const { tree } = proof.compressedAccount;
const { value } = await ask("http://localhost:8899", "getAccountInfo", [tree, { encoding: "base64" }]);
const trustedOnchainRoots = readStateTreeRoots({ owner: value.owner, data: value.data[0] });

const verdict = await verifyBloodProof(proof, { trustedOnchainRoots, expected: { hash } });

if (!verdict.valid) throw new Error(`Not shown to be in the tree (${verdict.trustLevel})`);
```

### Tier-2 Account Proof V2 (with Official Pinned Mainnet Key)

```ts
import {
  BLOOD_MAINNET_ATTESTATION_PUBKEY,
  verifyBloodProof,
} from "./index.ts";

const epoch = await fetch("https://node.bloodclient.app/state/v1/proof/epoch").then((r) => r.json());
const trustedLeaders = (epoch.validators ?? []).map((v: { nodePubkey: string }) => v.nodePubkey);

const account = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const accountProof = await fetch(`https://node.bloodclient.app/state/v1/proof/account/${account}`).then((r) => r.json());

const verdict = await verifyBloodProof(accountProof, {
  trustedLeaders,
  trustedAttestationPubkeys: [BLOOD_MAINNET_ATTESTATION_PUBKEY],
  // A valid receipt about another account, or one of yesterday, is no answer to your question.
  expected: { pubkey: account, maxAgeMs: 60_000 },
});

if (!verdict.valid || verdict.trustLevel !== "trusted_pinned") {
  throw new Error(`Rejected account proof (${verdict.trustLevel})`);
}
```

## Run Verification Suite

```bash
npm --prefix packages/verify test
```

The site checks with this very file: [`/verify-rpc`](https://bloodclient.app/verify-rpc) uses the copy in `web/src/lib/verify-package.ts`, and a test of the site fails if the two differ. After a change here:

```bash
cp packages/verify/index.ts web/src/lib/verify-package.ts
```
