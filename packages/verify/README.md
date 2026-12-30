# @bloodclient/verify

Zero-dependency TypeScript cryptographic verifier for Blood Client proofs across modern browsers and Node.js 22+/24+. Uses strictly WebCrypto (`crypto.subtle` SHA-256 + Ed25519) and an embedded Base58/Hex codec.

## Mandatory Authority Pinning (Fail-Closed Default)

Verifying an Ed25519 signature against a public key supplied *inside* the proof only checks self-consistency — an attacker can fabricate a non-existent block or account receipt signed by their own freshly generated keypair.

`verifyBloodProof(proof, options)` is **fail-closed by default**:

- **Tier-1 `block` / `transaction` / `tx` proofs (or any proof carrying `fecSeal` / `fecSeal64`):** You MUST pin `options.trustedLeaders` (the expected slot leader pubkey or active epoch validator roster from `/v1/proof/epoch` or your own trusted leader schedule). Unpinned or mismatched leaders fail with `UNTRUSTED_SIGNER`, `valid: false`, and `trustLevel: "untrusted_rejected"`.
- **Tier-2 `account` receipts (or any proof carrying `attestation` / `receipt`):** You MUST pin `options.trustedAttestationPubkeys` (your pinned Blood node Ed25519 attestation pubkey). Unpinned or mismatched attestation signers fail with `UNTRUSTED_SIGNER`, `valid: false`, and `trustLevel: "untrusted_rejected"`.
- **Optional Epoch Root Pinning:** Pass `options.trustedEpochValidatorSetRoot` to pin `epochValidatorSetRoot` (and verify optional `epochInclusionProof` Merkle branches).
- **Offline Tamper Demos / Test Harnesses Only:** Pass `{ allowUntrustedSelfSigned: true }` to verify mathematical integrity on self-signed ephemeral fixtures. The returned `trustLevel` is always `"untrusted_self_signed"` so callers never confuse demo fixtures with pinned mainnet proofs.

### `trustLevel` Values

| `trustLevel` | Meaning |
| --- | --- |
| `"trusted_pinned"` | Every cryptographic check passed AND every signer matched a caller-pinned authority. |
| `"untrusted_self_signed"` | Math checked under explicit `allowUntrustedSelfSigned: true` without pinned authority trust. |
| `"untrusted_rejected"` | Missing/mismatched authority pin (`UNTRUSTED_SIGNER`), invalid signature, or failed integrity check (`valid: false`). |

## Cryptographic Honesty Model

Blood Client separates proofs into explicit security tiers:

1. **Tier 1 (`L1_CRYPTOGRAPHIC_PROOF`)** — Trustless cryptographic verification directly against pinned Solana leader signatures and Merkle commitments:
   - `verifyLeaderFecSeal(leaderPubkey, fecRoot, fecSeal64)`: Verifies the Solana block producer's 64-byte Ed25519 seal over a 32-byte FEC Merkle root.
   - `verifyBlockIdBranch(fecRoot, fecIndex, branch20B, expectedBlockId)`: Verifies the exact 20-byte-truncated SHA-256 `SOLANA_MERKLE_SHREDS_NODE` branch matching `node/shred.blood::block_id`.
   - Shred leaf commitment (`SOLANA_MERKLE_SHREDS_LEAF`): Binds blockhashes and transaction signatures directly into the leader-signed FEC root.
2. **Tier 1 (`L1_POSEIDON_MERKLE_PROOF`)** — Light Protocol compressed accounts verified against canonical V2 BN254 Poseidon state tree roots (`computed_root == onchain_root`), pinned `trustedOnchainRoots`, and 128-byte BN254 Groth16 proofs.
3. **Tier 2 (`FRAUD_PROVABLE_ATTESTATION`)** — Raw L1 Solana account reads (`getAccountInfo`, `getBalance`).
   - Solana's SIMD-0215 `AccountsLtHash` is a flat 2,048-byte additive homomorphic lattice sum (`1,024 x u16` BLAKE3 XOF limbs mod `2^16`) over all live accounts. It does **not** yield a sublinear `O(log N)` L1 inclusion proof for a single account.
   - Instead, Blood signs a deterministic Ed25519 receipt binding `(slot, block_id, bank_hash, account_pubkey, owner, lamports, executable, data_len, data_sha256, lthash_checksum)`. Any discrepancy against mainnet replay is non-repudiable, cryptographically provable fraud.

## Quick Start

### Tier-1 Block Proof (with Pinned Leaders)

```ts
import { verifyBloodProof } from "@bloodclient/verify";

// 1. Load pinned epoch authority roster (or pin your own known leader schedule)
const epoch = await fetch("https://rpc.bloodclient.app/v1/proof/epoch").then((r) => r.json());
const trustedLeaders = (epoch.validators ?? []).map((v: { nodePubkey: string }) => v.nodePubkey);

// 2. Fetch and verify the live block proof with mandatory authority pinning
const proof = await fetch("https://rpc.bloodclient.app/v1/proof/block/latest").then((r) => r.json());
const verdict = await verifyBloodProof(proof, {
  trustedLeaders,
  trustedEpochValidatorSetRoot: epoch.epochValidatorSetRoot ?? undefined,
});

console.log(verdict.valid, verdict.trustLevel, verdict.tier, `${verdict.totalMs} ms`);
for (const check of verdict.checks) {
  console.log(check.name, check.ok ? "PASS" : "FAIL", `${check.elapsedMs} ms`, check.detail);
}
```

### Tier-2 Account Receipt (with Pinned Attestation Pubkey)

```ts
import { verifyBloodProof } from "@bloodclient/verify";

const PINNED_BLOOD_ATTESTATION_PUBKEY = "<pinned-base58-attestation-pubkey>";
const epoch = await fetch("https://rpc.bloodclient.app/v1/proof/epoch").then((r) => r.json());
const trustedLeaders = (epoch.validators ?? []).map((v: { nodePubkey: string }) => v.nodePubkey);

const accountProof = await fetch(
  "https://rpc.bloodclient.app/v1/proof/account/EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
).then((r) => r.json());

const verdict = await verifyBloodProof(accountProof, {
  trustedLeaders,
  trustedAttestationPubkeys: [PINNED_BLOOD_ATTESTATION_PUBKEY],
});

if (!verdict.valid || verdict.trustLevel !== "trusted_pinned") {
  throw new Error(`Rejected untrusted proof (${verdict.trustLevel})`);
}
```

## Run Tests

```bash
node --test packages/verify/verify.test.ts
```
