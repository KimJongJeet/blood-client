# @bloodclient/verify

Zero-dependency TypeScript cryptographic verifier for Blood Client proofs across modern browsers and Node.js 22+/24+. Uses strictly WebCrypto (`crypto.subtle` SHA-256 + Ed25519) and an embedded Base58/Hex codec.

## Cryptographic Honesty Model

Blood Client separates proofs into two explicit security tiers:

1. **Tier 1 (`L1_CRYPTOGRAPHIC_PROOF`)** — Trustless cryptographic verification directly against Solana leader signatures and Merkle commitments:
   - `verifyLeaderFecSeal(leaderPubkey, fecRoot, fecSeal64)`: Verifies the Solana block producer's 64-byte Ed25519 seal over a 32-byte FEC Merkle root.
   - `verifyBlockIdBranch(fecRoot, fecIndex, branch20B, expectedBlockId)`: Verifies the exact 20-byte-truncated SHA-256 `SOLANA_MERKLE_SHREDS_NODE` branch matching `node/shred.blood::block_id`.
   - Shred leaf commitment (`SOLANA_MERKLE_SHREDS_LEAF`): Binds blockhashes and transaction signatures directly into the leader-signed FEC root.
2. **Tier 1 (`L1_POSEIDON_MERKLE_PROOF`)** — Light Protocol compressed accounts verified against canonical V2 BN254 Poseidon state tree roots (`computed_root == onchain_root`) and 128-byte BN254 Groth16 proofs.
3. **Tier 2 (`FRAUD_PROVABLE_ATTESTATION`)** — Raw L1 Solana account reads (`getAccountInfo`, `getBalance`).
   - Solana's SIMD-0215 `AccountsLtHash` is a flat 2,048-byte additive homomorphic lattice sum (`1,024 x u16` BLAKE3 XOF limbs mod `2^16`) over all live accounts. It does **not** yield a sublinear `O(log N)` L1 inclusion proof for a single account.
   - Instead, Blood signs a deterministic 228-byte Ed25519 receipt (`BLOOD_ATTEST_V1`) binding `(slot, block_id, bank_hash, account_pubkey, owner, lamports, executable, data_len, data_sha256, lthash_checksum)`. Any discrepancy against mainnet replay is non-repudiable, cryptographically provable fraud.

## Quick Start

```ts
import { verifyBloodProof } from "@bloodclient/verify";

const res = await fetch("https://rpc.bloodclient.app/v1/proof/block/latest");
const proof = await res.json();
const verdict = await verifyBloodProof(proof);

console.log(verdict.valid, verdict.tier, `${verdict.totalMs} ms`);
for (const check of verdict.checks) {
  console.log(check.name, check.ok ? "PASS" : "FAIL", `${check.elapsedMs} ms`, check.detail);
}
```

## Run Tests

```bash
node --test packages/verify/verify.test.ts
```
