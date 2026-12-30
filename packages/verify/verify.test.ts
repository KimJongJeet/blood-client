import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type AttestationReceiptFields,
  type BloodProofBundle,
  computeBlockId,
  decodeBase58,
  decodeHex,
  encodeAttestationReceiptPayload,
  encodeBase58,
  encodeHex,
  extractBlockIdBranch,
  extractMerkleBranch,
  MERKLE_STEP_BYTES,
  merkleTreeNode,
  PROOF_TIERS,
  sha256,
  shredLeafHash,
  SOLANA_MERKLE_SHREDS_LEAF_PREFIX,
  SOLANA_MERKLE_SHREDS_NODE_PREFIX,
  verifyAttestationReceipt,
  verifyBlockIdBranch,
  verifyBloodProof,
  verifyLeaderFecSeal,
} from "./index.ts";

async function generateEd25519Keypair(): Promise<{
  publicKeyBytes: Uint8Array;
  publicKeyBase58: string;
  privateKey: CryptoKey;
}> {
  const kp = (await crypto.subtle.generateKey(
    { name: "Ed25519" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const rawPub = new Uint8Array(await crypto.subtle.exportKey("raw", kp.publicKey));
  return {
    publicKeyBytes: rawPub,
    publicKeyBase58: encodeBase58(rawPub),
    privateKey: kp.privateKey,
  };
}

async function signEd25519(privateKey: CryptoKey, message: Uint8Array): Promise<Uint8Array> {
  const buf = new Uint8Array(new ArrayBuffer(message.byteLength));
  buf.set(message);
  const sig = await crypto.subtle.sign("Ed25519", privateKey, buf);
  return new Uint8Array(sig);
}

function flipBit(bytes: Uint8Array, byteIndex: number, bitMask = 0x01): Uint8Array {
  const copy = bytes.slice();
  copy[byteIndex] ^= bitMask;
  return copy;
}

/**
 * Constructs a real Tier-1 block proof with:
 * - Real WebCrypto Ed25519 leader keypair & 64-byte FEC seal
 * - Real 64-leaf shred Merkle tree (`SOLANA_MERKLE_SHREDS_LEAF` + `SOLANA_MERKLE_SHREDS_NODE`)
 * - Real multi-FEC `block_id` Merkle tree matching `node/shred.blood::block_id`
 */
async function buildRealSignedBlockFixture() {
  const leader = await generateEd25519Keypair();
  const slot = 354_920_118;
  const parentSlot = slot - 1;
  const parentBlockId = await sha256(new TextEncoder().encode("parent-block-id-354920117"));
  const blockhash = await sha256(new TextEncoder().encode("mainnet-poh-last-tick-354920118"));
  const txSignature = new Uint8Array(64);
  for (let i = 0; i < 64; i += 1) txSignature[i] = (i * 19 + 7) & 0xff;

  // Build 8 shred leaves inside the final FEC set; shred #3 embeds blockhash at offset 24 and txSig at offset 64.
  const shredPayloads: Uint8Array[] = [];
  const shredLeaves: Uint8Array[] = [];
  const targetShredIndex = 3;
  const blockhashOffset = 24;
  const txSignatureOffset = 64;

  for (let i = 0; i < 8; i += 1) {
    const payload = new Uint8Array(160);
    payload[0] = 0x96; // Chained Merkle data shred variant
    payload[1] = i;
    if (i === targetShredIndex) {
      payload.set(blockhash, blockhashOffset);
      payload.set(txSignature, txSignatureOffset);
    } else {
      payload.fill((i + 1) * 17, 8, 160);
    }
    shredPayloads.push(payload);
    shredLeaves.push(await shredLeafHash(payload));
  }

  const { root: targetFecRoot, branch20B: shredBranch20B } = await extractMerkleBranch(
    shredLeaves,
    targetShredIndex,
  );

  // Build a 5-FEC-set block (odd leaf count tests self-pairing parity with `node/shred.blood::block_id`)
  const fecRoots: Uint8Array[] = [];
  for (let s = 0; s < 5; s += 1) {
    if (s === 4) {
      fecRoots.push(targetFecRoot);
    } else {
      fecRoots.push(await sha256(new TextEncoder().encode(`fec-set-root-${slot}-${s}`)));
    }
  }

  const fecIndex = 4;
  const { blockId, branch20B } = await extractBlockIdBranch(
    fecRoots,
    parentSlot,
    parentBlockId,
    fecIndex,
  );
  const directBlockId = await computeBlockId(fecRoots, parentSlot, parentBlockId);
  assert.equal(encodeHex(blockId), encodeHex(directBlockId));

  const fecSeal64 = await signEd25519(leader.privateKey, targetFecRoot);

  const proof: BloodProofBundle = {
    kind: "block",
    slot,
    blockId,
    blockhash,
    leaderPubkey: leader.publicKeyBytes,
    fecRoot: targetFecRoot,
    fecIndex,
    fecSeal64,
    branch20B,
    chainedPrevFecRoot: fecRoots[3],
    chainedRoot: fecRoots[3],
    shredLeaf: {
      shredPayload: shredPayloads[targetShredIndex],
      shredIndexInSet: targetShredIndex,
      shredBranch20B,
      blockhashOffset,
      txSignatureOffset,
    },
  };

  return {
    leader,
    slot,
    parentSlot,
    parentBlockId,
    blockhash,
    txSignature,
    fecRoots,
    fecIndex,
    targetFecRoot,
    blockId,
    branch20B,
    fecSeal64,
    shredPayloads,
    targetShredIndex,
    shredBranch20B,
    proof,
  };
}

test("Base58 and Hex codecs round-trip zero-prefixed keys and hashes cleanly", () => {
  const zeroPrefixed = new Uint8Array([0, 0, 1, 2, 3, 255, 128, 0, 42]);
  const b58 = encodeBase58(zeroPrefixed);
  assert.ok(b58.startsWith("11"));
  assert.deepEqual(decodeBase58(b58), zeroPrefixed);

  const hex = encodeHex(zeroPrefixed);
  assert.equal(hex, "0000010203ff80002a");
  assert.deepEqual(decodeHex(`0x${hex}`), zeroPrefixed);
});

test("merkleTreeNode enforces exact 20-byte truncation and SOLANA_MERKLE_SHREDS_NODE prefix", async () => {
  assert.equal(SOLANA_MERKLE_SHREDS_LEAF_PREFIX, "\x00SOLANA_MERKLE_SHREDS_LEAF");
  assert.equal(SOLANA_MERKLE_SHREDS_NODE_PREFIX, "\x01SOLANA_MERKLE_SHREDS_NODE");
  assert.equal(MERKLE_STEP_BYTES, 20);

  const leftA = new Uint8Array(32).fill(0x11);
  const leftB = leftA.slice();
  leftB[25] ^= 0xff; // Byte 25 is beyond the 20-byte truncation boundary!

  const right = new Uint8Array(32).fill(0x22);
  const hA = await merkleTreeNode(leftA, right);
  const hB = await merkleTreeNode(leftB, right);
  assert.deepEqual(hA, hB, "Bytes 20..31 must be truncated before hashing internal Merkle nodes");

  const leftC = flipBit(leftA, 19); // Byte 19 IS inside the 20-byte prefix
  const hC = await merkleTreeNode(leftC, right);
  assert.notDeepEqual(hA, hC, "Flipping bit inside bytes 0..19 must change the node hash");
});

test("verifyBlockIdBranch verifies every FEC set root and parent-tie leaf in an odd-sized Solana block_id tree", async () => {
  const fx = await buildRealSignedBlockFixture();

  // Verify every FEC set leaf (0..4) against the exact block_id
  for (let i = 0; i < fx.fecRoots.length; i += 1) {
    const { branch20B } = await extractBlockIdBranch(
      fx.fecRoots,
      fx.parentSlot,
      fx.parentBlockId,
      i,
    );
    const res = await verifyBlockIdBranch(fx.fecRoots[i], i, branch20B, fx.blockId);
    assert.equal(res.ok, true, `FEC root #${i} must verify against block_id`);
    assert.equal(res.computedBlockIdBase58, encodeBase58(fx.blockId));
    assert.equal(res.steps.length, branch20B.length);
  }

  // Also test Base58 + hex string input encodings and structured state/src/proof.rs blockIdBranch objects
  const strRes = await verifyBlockIdBranch(
    encodeBase58(fx.targetFecRoot),
    fx.fecIndex,
    fx.branch20B.map((s) => encodeHex(s)),
    encodeBase58(fx.blockId),
  );
  assert.equal(strRes.ok, true);

  let walkIdx = fx.fecIndex;
  const structuredBranch = fx.branch20B.map((s) => {
    const isRight = (walkIdx & 1) === 0;
    walkIdx = Math.floor(walkIdx / 2);
    return { sibling: encodeBase58(s), siblingHex: encodeHex(s), isRight };
  });
  const structuredRes = await verifyBlockIdBranch(
    encodeBase58(fx.targetFecRoot),
    fx.fecIndex,
    structuredBranch,
    encodeBase58(fx.blockId),
  );
  assert.equal(structuredRes.ok, true);
});

test("verifyLeaderFecSeal verifies real WebCrypto Ed25519 seals and rejects 1-bit tamper", async () => {
  const fx = await buildRealSignedBlockFixture();

  const good = await verifyLeaderFecSeal(
    fx.leader.publicKeyBase58,
    encodeBase58(fx.targetFecRoot),
    encodeBase58(fx.fecSeal64),
  );
  assert.equal(good.ok, true);
  assert.ok(good.elapsedMs >= 0);

  // 1-bit flip on signature
  const tamperedSig = await verifyLeaderFecSeal(
    fx.leader.publicKeyBytes,
    fx.targetFecRoot,
    flipBit(fx.fecSeal64, 0, 0x01),
  );
  assert.equal(tamperedSig.ok, false);

  // 1-bit flip on FEC root
  const tamperedRoot = await verifyLeaderFecSeal(
    fx.leader.publicKeyBytes,
    flipBit(fx.targetFecRoot, 31, 0x80),
    fx.fecSeal64,
  );
  assert.equal(tamperedRoot.ok, false);

  // Rogue leader key
  const rogue = await generateEd25519Keypair();
  const wrongLeader = await verifyLeaderFecSeal(
    rogue.publicKeyBytes,
    fx.targetFecRoot,
    fx.fecSeal64,
  );
  assert.equal(wrongLeader.ok, false);
});

test("verifyBloodProof accepts valid pinned Tier-1 block & tx proofs and catches 1-bit tamper on blockhash, leader seal, and Merkle sibling", async () => {
  const fx = await buildRealSignedBlockFixture();
  const pinnedOpts = { trustedLeaders: [fx.leader.publicKeyBytes] };

  // 1. Valid Tier-1 block proof with pinned leader
  const validRes = await verifyBloodProof(fx.proof, pinnedOpts);
  assert.equal(validRes.valid, true);
  assert.equal(validRes.tier, PROOF_TIERS.L1_CRYPTOGRAPHIC_PROOF);
  assert.equal(validRes.trustLevel, "trusted_pinned");
  assert.equal(validRes.checks.length, 5);
  assert.ok(validRes.checks.every((c) => c.ok));
  assert.equal(
    validRes.checks.find((c) => c.name === "trusted_leader_authority")?.ok,
    true,
  );
  assert.ok(validRes.totalMs >= 0);

  // 2. Valid Tier-1 transaction inclusion proof (both "transaction" and wire "tx" kind)
  const txProof: BloodProofBundle = {
    ...fx.proof,
    kind: "transaction",
    txSignature: fx.txSignature,
  };
  const validTx = await verifyBloodProof(txProof, pinnedOpts);
  assert.equal(validTx.valid, true);
  assert.equal(validTx.tier, PROOF_TIERS.L1_CRYPTOGRAPHIC_PROOF);
  assert.equal(validTx.trustLevel, "trusted_pinned");
  assert.ok(validTx.checks.some((c) => c.name === "tx_shred_inclusion" && c.ok));

  // 3. 1-bit tamper on blockhash -> caught by blockhash_commitment
  const badBlockhash = await verifyBloodProof(
    {
      ...fx.proof,
      blockhash: flipBit(fx.blockhash, 12, 0x04),
    },
    pinnedOpts,
  );
  assert.equal(badBlockhash.valid, false);
  assert.equal(badBlockhash.trustLevel, "untrusted_rejected");
  assert.equal(
    badBlockhash.checks.find((c) => c.name === "blockhash_commitment")?.ok,
    false,
  );

  // 4. 1-bit tamper on leader Ed25519 seal -> caught by leader_fec_seal
  const badSeal = await verifyBloodProof(
    {
      ...fx.proof,
      fecSeal64: flipBit(fx.fecSeal64, 42, 0x02),
    },
    pinnedOpts,
  );
  assert.equal(badSeal.valid, false);
  assert.equal(badSeal.trustLevel, "untrusted_rejected");
  assert.equal(
    badSeal.checks.find((c) => c.name === "leader_fec_seal")?.ok,
    false,
  );

  // 5. 1-bit tamper on 20-byte Merkle sibling -> caught by block_id_merkle_branch
  const badBranch = fx.branch20B.map((s, idx) => (idx === 0 ? flipBit(s, 5, 0x10) : s));
  const badMerkle = await verifyBloodProof(
    {
      ...fx.proof,
      branch20B: badBranch,
    },
    pinnedOpts,
  );
  assert.equal(badMerkle.valid, false);
  assert.equal(badMerkle.trustLevel, "untrusted_rejected");
  assert.equal(
    badMerkle.checks.find((c) => c.name === "block_id_merkle_branch")?.ok,
    false,
  );

  // 6. 1-bit tamper on transaction signature -> caught by tx_shred_inclusion
  const badTx = await verifyBloodProof(
    {
      ...txProof,
      txSignature: flipBit(fx.txSignature, 0, 0x01),
    },
    pinnedOpts,
  );
  assert.equal(badTx.valid, false);
  assert.equal(badTx.trustLevel, "untrusted_rejected");
  assert.equal(
    badTx.checks.find((c) => c.name === "tx_shred_inclusion")?.ok,
    false,
  );
});

test("verifyAttestationReceipt and verifyBloodProof verify pinned Tier-2 FRAUD_PROVABLE_ATTESTATION receipts and catch 1-bit tamper", async () => {
  const bloodAttestKey = await generateEd25519Keypair();
  const fx = await buildRealSignedBlockFixture();

  const bankHash = await sha256(new TextEncoder().encode("simd-0223-bank-hash"));
  const accountPubkey = await sha256(new TextEncoder().encode("solana-account-pubkey"));
  const ownerPubkey = new Uint8Array(32); // System program (32 zero bytes)
  const dataSha256 = await sha256(new TextEncoder().encode("account-data-bytes"));
  const lthashChecksum = await sha256(new TextEncoder().encode("simd-0215-lthash-checksum"));

  const receiptFields: AttestationReceiptFields = {
    slot: fx.slot,
    blockId: fx.blockId,
    bankHash,
    accountPubkey,
    owner: ownerPubkey,
    lamports: 42_500_000_000n,
    executable: false,
    dataLen: 165,
    dataSha256,
    lthashChecksum,
  };

  const payloadBytes = encodeAttestationReceiptPayload(receiptFields);
  assert.equal(payloadBytes.byteLength, 228);

  const signature64 = await signEd25519(bloodAttestKey.privateKey, payloadBytes);

  // Direct verification with structured fields and with raw bytes
  const okStructured = await verifyAttestationReceipt(
    bloodAttestKey.publicKeyBase58,
    receiptFields,
    encodeBase58(signature64),
  );
  assert.equal(okStructured.ok, true);

  const okRaw = await verifyAttestationReceipt(
    bloodAttestKey.publicKeyBytes,
    payloadBytes,
    signature64,
  );
  assert.equal(okRaw.ok, true);

  // Unified verifyBloodProof MUST classify raw L1 account proofs strictly as FRAUD_PROVABLE_ATTESTATION
  const accountProof: BloodProofBundle = {
    kind: "account",
    slot: fx.slot,
    blockId: fx.blockId,
    leaderPubkey: fx.leader.publicKeyBytes,
    fecRoot: fx.targetFecRoot,
    fecIndex: fx.fecIndex,
    fecSeal64: fx.fecSeal64,
    branch20B: fx.branch20B,
    attestation: {
      bloodAttestPubkey: bloodAttestKey.publicKeyBytes,
      receiptPayload: receiptFields,
      signature64,
    },
  };

  const pinnedAccountOpts = {
    trustedLeaders: [fx.leader.publicKeyBytes],
    trustedAttestationPubkeys: [bloodAttestKey.publicKeyBytes],
  };

  const verifiedAccount = await verifyBloodProof(accountProof, pinnedAccountOpts);
  assert.equal(verifiedAccount.valid, true);
  assert.equal(verifiedAccount.tier, PROOF_TIERS.FRAUD_PROVABLE_ATTESTATION);
  assert.equal(verifiedAccount.trustLevel, "trusted_pinned");
  assert.equal(
    verifiedAccount.checks.find((c) => c.name === "attestation_receipt")?.ok,
    true,
  );
  assert.equal(
    verifiedAccount.checks.find((c) => c.name === "trusted_attestation_authority")?.ok,
    true,
  );

  // 1-bit tamper on lamports inside receipt -> rejected
  const tamperedLamports = await verifyBloodProof(
    {
      ...accountProof,
      attestation: {
        bloodAttestPubkey: bloodAttestKey.publicKeyBytes,
        receiptPayload: { ...receiptFields, lamports: 42_500_000_001n },
        signature64,
      },
    },
    pinnedAccountOpts,
  );
  assert.equal(tamperedLamports.valid, false);
  assert.equal(tamperedLamports.trustLevel, "untrusted_rejected");
  assert.equal(
    tamperedLamports.checks.find((c) => c.name === "attestation_receipt")?.ok,
    false,
  );

  // 1-bit tamper on attestation signature -> rejected
  const tamperedAttestSig = await verifyAttestationReceipt(
    bloodAttestKey.publicKeyBytes,
    receiptFields,
    flipBit(signature64, 63, 0x01),
  );
  assert.equal(tamperedAttestSig.ok, false);
});

test("SECURITY: verifyBloodProof rejects forged blocks and unpinned signers by default (fail-closed)", async () => {
  // Attacker invents a non-existent block and signs it with their own freshly generated Ed25519 keypair
  const forged = await buildRealSignedBlockFixture();
  const realMainnetLeader = await generateEd25519Keypair();

  // 1. Default options (no pins) MUST reject with UNTRUSTED_SIGNER & untrusted_rejected
  const unpinnedDefault = await verifyBloodProof(forged.proof);
  assert.equal(unpinnedDefault.valid, false);
  assert.equal(unpinnedDefault.trustLevel, "untrusted_rejected");
  const defaultAuthCheck = unpinnedDefault.checks.find(
    (c) => c.name === "trusted_leader_authority",
  );
  assert.ok(defaultAuthCheck);
  assert.equal(defaultAuthCheck?.ok, false);
  assert.match(defaultAuthCheck?.detail ?? "", /UNTRUSTED_SIGNER/);

  // 2. Pinned to real leader MUST reject attacker-signed block with UNTRUSTED_SIGNER
  const wrongLeaderPin = await verifyBloodProof(forged.proof, {
    trustedLeaders: [realMainnetLeader.publicKeyBase58],
  });
  assert.equal(wrongLeaderPin.valid, false);
  assert.equal(wrongLeaderPin.trustLevel, "untrusted_rejected");
  const wrongAuthCheck = wrongLeaderPin.checks.find(
    (c) => c.name === "trusted_leader_authority",
  );
  assert.ok(wrongAuthCheck);
  assert.equal(wrongAuthCheck?.ok, false);
  assert.match(wrongAuthCheck?.detail ?? "", /UNTRUSTED_SIGNER/);

  // 3. Explicit allowUntrustedSelfSigned: true allows math check for demos, but MUST mark trustLevel as untrusted_self_signed
  const selfSignedDemo = await verifyBloodProof(forged.proof, {
    allowUntrustedSelfSigned: true,
  });
  assert.equal(selfSignedDemo.valid, true);
  assert.equal(selfSignedDemo.trustLevel, "untrusted_self_signed");

  // 4. Forged Tier-2 receipt signed by attacker keypair MUST fail under default options AND when pinned to real attestation pubkey
  const realAttestKey = await generateEd25519Keypair();
  const attackerAttestKey = await generateEd25519Keypair();
  const payloadHash = await sha256(new TextEncoder().encode("forged-account-balance-1M-sol"));
  const forgedSig = await signEd25519(attackerAttestKey.privateKey, payloadHash);

  const forgedWireAccountProof: BloodProofBundle = {
    kind: "account",
    slot: forged.slot,
    receipt: {
      attestationPubkey: attackerAttestKey.publicKeyBase58,
      payloadHash: encodeBase58(payloadHash),
      signature: encodeBase58(forgedSig),
    },
  };

  const unpinnedReceipt = await verifyBloodProof(forgedWireAccountProof);
  assert.equal(unpinnedReceipt.valid, false);
  assert.equal(unpinnedReceipt.trustLevel, "untrusted_rejected");
  assert.match(
    unpinnedReceipt.checks.find((c) => c.name === "trusted_attestation_authority")?.detail ?? "",
    /UNTRUSTED_SIGNER/,
  );

  const pinnedWrongReceipt = await verifyBloodProof(forgedWireAccountProof, {
    trustedAttestationPubkeys: [realAttestKey.publicKeyBase58],
  });
  assert.equal(pinnedWrongReceipt.valid, false);
  assert.equal(pinnedWrongReceipt.trustLevel, "untrusted_rejected");
  assert.match(
    pinnedWrongReceipt.checks.find((c) => c.name === "trusted_attestation_authority")?.detail ?? "",
    /UNTRUSTED_SIGNER/,
  );

  // 5. Real wire-format receipt & real wire-format Tier-1 block proof pass ONLY when pinned to matching authorities
  const realSig = await signEd25519(realAttestKey.privateKey, payloadHash);
  const validWireAccountProof: BloodProofBundle = {
    kind: "account",
    slot: forged.slot,
    l1BlockAnchor: {
      kind: "block",
      slot: forged.slot,
      leader: forged.leader.publicKeyBase58,
      blockId: encodeBase58(forged.blockId),
      lastBlockhash: encodeBase58(forged.blockhash),
      fecRoot: encodeBase58(forged.targetFecRoot),
      fecIndex: forged.fecIndex,
      fecSeal: encodeBase58(forged.fecSeal64),
      blockIdBranch: forged.branch20B.map((s) => encodeHex(s)),
    },
    receipt: {
      attestationPubkey: realAttestKey.publicKeyBase58,
      payloadHash: encodeBase58(payloadHash),
      signature: encodeBase58(realSig),
    },
  };

  const validWireRes = await verifyBloodProof(validWireAccountProof, {
    trustedLeaders: [forged.leader.publicKeyBase58],
    trustedAttestationPubkeys: [realAttestKey.publicKeyBase58],
  });
  assert.equal(validWireRes.valid, true);
  assert.equal(validWireRes.tier, PROOF_TIERS.FRAUD_PROVABLE_ATTESTATION);
  assert.equal(validWireRes.trustLevel, "trusted_pinned");

  // 6. Epoch validator set root pinning catches forged epoch root
  const epochLeaves = [
    await sha256(forged.leader.publicKeyBytes),
    await sha256(realMainnetLeader.publicKeyBytes),
  ];
  const { root: realEpochRoot, branch20B: epochBranch } = await extractMerkleBranch(epochLeaves, 0);
  const fakeEpochRoot = flipBit(realEpochRoot, 0, 0x01);

  const validEpochRes = await verifyBloodProof(
    {
      ...forged.proof,
      epochValidatorSetRoot: encodeBase58(realEpochRoot),
      epochInclusionProof: {
        leafHash: epochLeaves[0],
        leafIndex: 0,
        branch20B: epochBranch,
      },
    },
    {
      trustedLeaders: [forged.leader.publicKeyBase58],
      trustedEpochValidatorSetRoot: encodeBase58(realEpochRoot),
    },
  );
  assert.equal(validEpochRes.valid, true);
  assert.equal(validEpochRes.trustLevel, "trusted_pinned");

  const mismatchedEpochRes = await verifyBloodProof(
    {
      ...forged.proof,
      epochValidatorSetRoot: encodeBase58(fakeEpochRoot),
    },
    {
      trustedLeaders: [forged.leader.publicKeyBase58],
      trustedEpochValidatorSetRoot: encodeBase58(realEpochRoot),
    },
  );
  assert.equal(mismatchedEpochRes.valid, false);
  assert.equal(mismatchedEpochRes.trustLevel, "untrusted_rejected");
  assert.match(
    mismatchedEpochRes.checks.find((c) => c.name === "trusted_epoch_validator_set_root")?.detail ?? "",
    /UNTRUSTED_SIGNER/,
  );

  // 7. Empty / unrecognized proof bundle guard -> MUST NEVER return valid: true
  const emptyRes = await verifyBloodProof(
    { kind: "unknown_kind" as unknown as BloodProofBundle["kind"], slot: 0 },
    { allowUntrustedSelfSigned: true },
  );
  assert.equal(emptyRes.valid, false);
  assert.equal(emptyRes.trustLevel, "untrusted_rejected");
});
