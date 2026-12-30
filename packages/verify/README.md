# @bloodclient/verify

Zero-dependency TypeScript cryptographic verifier for Blood Client proofs across modern browsers and Node.js 22+/24+. Uses strictly WebCrypto (`crypto.subtle` SHA-256 + Ed25519) and an embedded Base58/Hex/Base64 codec.

## Official Mainnet Attestation Public Key

Pin Blood Client's official Mainnet Ed25519 attestation public key for all Tier-2 (`FRAUD_PROVABLE_ATTESTATION`) account receipts:

```ts
import { BLOOD_MAINNET_ATTESTATION_PUBKEY } from "@bloodclient/verify";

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
   - **Tier-1 `block` / `blockhash` / `tx` / `transaction` proofs:** Pin `options.trustedLeaders` (expected slot leader or active epoch validator roster from `/v1/proof/epoch`). Unpinned or mismatched leaders fail with `UNTRUSTED_SIGNER` and `trustLevel: "untrusted_rejected"`.
   - **Tier-2 `account` receipts:** Pin `options.trustedAttestationPubkeys` (e.g. `[BLOOD_MAINNET_ATTESTATION_PUBKEY]`). Unpinned or mismatched signers fail with `UNTRUSTED_SIGNER`.
   - **Optional Epoch Root Pinning:** Pass `options.trustedEpochValidatorSetRoot` to verify `epochValidatorSetRoot` and optional `epochInclusionProof`.
   - **Local Harnesses Only:** Pass `{ allowUntrustedSelfSigned: true }` to verify ephemeral self-signed fixtures; `trustLevel` is always `"untrusted_self_signed"`.
2. **Full-Field Account V2 Reconstruction (`BLOOD_ACCOUNT_STATE_V2` + `BLOOD_PROOF_RECEIPT_V2`):**
   - Never trusts `receipt.payloadHash` or `accountHash` on faith.
   - Rebuilds `accountHash` from `pubkey`, `slot`, `exists`, `accountSlot`, `lamports`, `owner`, `executable`, `rentEpoch`, `space`, `dataSha256`, `sure`, and `stale`, and asserts exact equality against `proof.accountHash`.
   - Rebuilds `payloadHash = SHA-256(BLOOD_PROOF_RECEIPT_V2 || ...)` from `pubkey`, `slot`, `accountHash`, `sure`, `stale`, `anchorSlot`, `anchorBlockId`, `anchorBankHash`, `lastWriteSig`, and `receipt.timestampMs`, and verifies the pinned Ed25519 signature over the **rebuilt** digest.
   - Mutating any user-visible account field (such as `lamports`, `owner`, `slot`, `sure`, `stale`, `rentEpoch`, `space`, `dataSha256`, `lastWriteSig`, or `timestampMs`) causes immediate rejection (`valid: false`).
3. **Mandatory Authenticated Solana Shreds (`shredLeaf` / `txShredLeaves`):**
   - **Block proofs REQUIRE `shredLeaf`** (missing `shredLeaf` fails closed with `MISSING_SHRED_LEAF`). Verifies shred header slot (`bytes 65..73 LE == proof.slot`), exact `blockhash` bytes at `blockhashOffset` inside the authenticated shred payload, `shredLeafHash(raw[64..proofOff])` + `shredBranch20B` -> `fecRoot`, leader Ed25519 `fecSeal` over `fecRoot`, and `fecRoot` + `blockIdBranch` -> `blockId`.
   - **Transaction proofs REQUIRE `txShredLeaves` (1 or 2 consecutive shreds) AND `shredLeaf`** (missing fails closed with `MISSING_TX_SHRED_LEAF`). Verifies every shred's header slot, shred Merkle branch, leader Ed25519 FEC seal, and `blockIdBranch`, strips Solana Merkle data shred headers/trailers cleanly, verifies consecutiveness across 2-shred split signatures, and confirms the exact 64-byte `txSignature` at `signatureOffsetInConcat`.
4. **Strict Top-Level Field Binding:**
   - Every top-level field outside `"unverified"` MUST be cryptographically verified. Decorative or informational metadata (human notes, node self-check flags, `txIndex`, `txHash`, `blockTime`, `bankHash`, `shredCount`) lives strictly inside `"unverified"`. Any unknown top-level field outside `"unverified"` fails closed with `UNKNOWN_UNSIGNED_FIELD`.

### `trustLevel` Values

| `trustLevel` | Meaning |
| --- | --- |
| `"trusted_pinned"` | Every cryptographic check passed AND every signer matched a caller-pinned authority. |
| `"untrusted_self_signed"` | Math verified under explicit `allowUntrustedSelfSigned: true` without pinned authority trust. |
| `"untrusted_rejected"` | Missing/mismatched authority pin (`UNTRUSTED_SIGNER`), missing shred leaf, tampered field, unknown unsigned field, or invalid signature (`valid: false`). |

## Cryptographic Honesty Model

1. **Tier 1 (`L1_CRYPTOGRAPHIC_PROOF`)** — Trustless cryptographic verification directly against pinned Solana leader signatures, authenticated raw Merkle data shreds, and 20-byte-truncated SHA-256 `block_id` branches.
2. **Tier 1 (`L1_POSEIDON_MERKLE_PROOF`)** — Light Protocol compressed accounts verified against canonical V2 BN254 Poseidon state roots (`computed_root == onchain_root`), pinned `trustedOnchainRoots`, and 128-byte BN254 Groth16 proofs.
3. **Tier 2 (`FRAUD_PROVABLE_ATTESTATION`)** — Raw L1 Solana account reads (`getAccountInfo`, `getBalance`). Solana's SIMD-0215 `AccountsLtHash` is a flat 2,048-byte additive homomorphic lattice hash without sublinear `O(log N)` inclusion proofs. Blood commits every account field into `BLOOD_ACCOUNT_STATE_V2` and signs `BLOOD_PROOF_RECEIPT_V2` with its pinned Ed25519 attestation key (`5WyFkG44zGTj5GjZbAoiKuTcDvAjuLZ78Jgmay9sKvcm`), anchored to a Tier-1 L1 block proof.

## Quick Start

### Tier-1 Block Proof (with Pinned Leaders)

```ts
import { verifyBloodProof } from "@bloodclient/verify";

const epoch = await fetch("https://rpc.bloodclient.app/v1/proof/epoch").then((r) => r.json());
const trustedLeaders = (epoch.validators ?? []).map((v: { nodePubkey: string }) => v.nodePubkey);

const proof = await fetch("https://rpc.bloodclient.app/v1/proof/block/latest").then((r) => r.json());
const verdict = await verifyBloodProof(proof, { trustedLeaders });

if (!verdict.valid || verdict.trustLevel !== "trusted_pinned") {
  throw new Error(`Rejected block proof (${verdict.trustLevel})`);
}
```

### Tier-2 Account Proof V2 (with Official Pinned Mainnet Key)

```ts
import {
  BLOOD_MAINNET_ATTESTATION_PUBKEY,
  verifyBloodProof,
} from "@bloodclient/verify";

const epoch = await fetch("https://rpc.bloodclient.app/v1/proof/epoch").then((r) => r.json());
const trustedLeaders = (epoch.validators ?? []).map((v: { nodePubkey: string }) => v.nodePubkey);

const accountProof = await fetch(
  "https://rpc.bloodclient.app/v1/proof/account/EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
).then((r) => r.json());

const verdict = await verifyBloodProof(accountProof, {
  trustedLeaders,
  trustedAttestationPubkeys: [BLOOD_MAINNET_ATTESTATION_PUBKEY],
});

if (!verdict.valid || verdict.trustLevel !== "trusted_pinned") {
  throw new Error(`Rejected account proof (${verdict.trustLevel})`);
}
```

## Run Verification Suite

```bash
npm --prefix packages/verify test
```
