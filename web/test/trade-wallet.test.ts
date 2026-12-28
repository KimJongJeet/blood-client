import assert from "node:assert/strict";
import { createPublicKey, verify } from "node:crypto";
import { test } from "node:test";
import {
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";
import { base58, decodeBase58 } from "../src/lib/base58.ts";
import {
  INSTANT_STORAGE_KEY,
  INSTANT_WALLET_ID,
  clearInstantWallet,
  createInstantWallet,
  encodeSecretKey,
  exportInstantSecretKey,
  importInstantWallet,
  loadInstantWallet,
  parseSecretKeyInput,
  publicKeyFromSecret,
  signWithSecret,
} from "../src/lib/trade-wallet.ts";

const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

function verifyEd25519(message: Uint8Array, publicKeyBytes: Uint8Array, signature: Uint8Array): boolean {
  const der = Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(publicKeyBytes)]);
  const key = createPublicKey({ key: der, format: "der", type: "spki" });
  return verify(null, Buffer.from(message), key, Buffer.from(signature));
}

function withMockWindowStorage<T>(run: (backing: Map<string, string>) => Promise<T> | T): Promise<T> {
  const backing = new Map<string, string>();
  const localStorageMock = {
    get length() {
      return backing.size;
    },
    clear() {
      backing.clear();
    },
    getItem(key: string) {
      return backing.has(key) ? backing.get(key)! : null;
    },
    key(index: number) {
      return Array.from(backing.keys())[index] ?? null;
    },
    removeItem(key: string) {
      backing.delete(key);
    },
    setItem(key: string, value: string) {
      backing.set(key, String(value));
    },
  } satisfies Storage;

  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", {
    value: { localStorage: localStorageMock },
    configurable: true,
    writable: true,
  });

  const restore = () => {
    if (previousWindow) {
      Object.defineProperty(globalThis, "window", previousWindow);
    } else {
      delete (globalThis as Record<string, unknown>).window;
    }
  };

  return Promise.resolve()
    .then(() => run(backing))
    .finally(restore);
}

test("base58 and decodeBase58 round-trip leading zeros, 32-byte pubkeys, and 64-byte keypairs", () => {
  const vectors: Array<[Uint8Array, string]> = [
    [new Uint8Array([0]), "1"],
    [new Uint8Array([0, 0, 0]), "111"],
    [new Uint8Array([0, 0, 1]), "112"],
    [new Uint8Array([0, 255, 0, 1]), "12UeoS"],
    [new TextEncoder().encode("Hello World!"), "2NEpo7TZRRrLZSi2U"],
    [new Uint8Array(32), "1".repeat(32)],
    [new Uint8Array(64), "1".repeat(64)],
  ];

  for (const [bytes, expected] of vectors) {
    const encoded = base58(bytes);
    assert.equal(encoded, expected);
    assert.deepEqual(decodeBase58(encoded), bytes);
  }

  // Known canonical Solana addresses (32-byte public keys)
  const knownAddresses = [
    SystemProgram.programId.toBase58(),
    "So11111111111111111111111111111111111111112",
    "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
    "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU",
  ];
  for (const address of knownAddresses) {
    const decoded = decodeBase58(address);
    assert.equal(decoded.length, 32);
    assert.deepEqual(decoded, new PublicKey(address).toBytes());
    assert.equal(base58(decoded), address);
  }

  // Random 32-byte pubkeys and 64-byte secret keys from real Solana Keypairs
  for (let i = 0; i < 16; i++) {
    const kp = Keypair.generate();
    const pubEncoded = base58(kp.publicKey.toBytes());
    assert.equal(pubEncoded, kp.publicKey.toBase58());
    assert.deepEqual(decodeBase58(pubEncoded), kp.publicKey.toBytes());

    const secretEncoded = base58(kp.secretKey);
    assert.deepEqual(decodeBase58(secretEncoded), kp.secretKey);
  }

  // Synthetic 64-byte buffers with leading zero runs
  const withLeadingZeros = new Uint8Array(64);
  withLeadingZeros[0] = 0;
  withLeadingZeros[1] = 0;
  withLeadingZeros[2] = 0;
  for (let i = 3; i < 64; i++) withLeadingZeros[i] = (i * 37) & 0xff;
  assert.deepEqual(decodeBase58(base58(withLeadingZeros)), withLeadingZeros);
});

test("decodeBase58 rejects empty strings and any non-base58 characters", () => {
  const invalidInputs = [
    "",
    "0",
    "O",
    "I",
    "l",
    "1O",
    "1110",
    " 123",
    "123 ",
    "abc\ndef",
    "abc+def",
    "abc/def=",
    "abc_def",
    "é",
  ];

  for (const bad of invalidInputs) {
    assert.throws(() => decodeBase58(bad), Error, `Expected decodeBase58 to reject ${JSON.stringify(bad)}`);
  }
});

test("parseSecretKeyInput supports Base58 and JSON arrays with whitespace trimming and rejects invalid inputs without throwing", () => {
  const kp = Keypair.generate();
  const base58Key = encodeSecretKey(kp.secretKey);
  const jsonKey = JSON.stringify(Array.from(kp.secretKey));

  assert.deepEqual(parseSecretKeyInput(base58Key), kp.secretKey);
  assert.deepEqual(parseSecretKeyInput(`  \n\t${base58Key}\r\n  `), kp.secretKey);
  assert.deepEqual(parseSecretKeyInput(jsonKey), kp.secretKey);
  assert.deepEqual(parseSecretKeyInput(`  \n ${jsonKey.replaceAll(",", ",\n  ")} \t `), kp.secretKey);

  const validJson = Array.from(kp.secretKey);
  const negativeByte = [...validJson];
  negativeByte[10] = -1;
  const overflowByte = [...validJson];
  overflowByte[10] = 256;
  const floatByte = [...validJson];
  floatByte[10] = 12.5;
  const stringByte: unknown[] = [...validJson];
  stringByte[10] = "12";
  const nullByte: unknown[] = [...validJson];
  nullByte[10] = null;

  const invalidInputs = [
    "",
    "   \n\t  ",
    "not-a-valid-key!@#",
    kp.publicKey.toBase58(), // 32 bytes, not 64
    base58(new Uint8Array(63)),
    base58(new Uint8Array(65)),
    "[]",
    JSON.stringify(validJson.slice(0, 63)),
    JSON.stringify([...validJson, 0]),
    JSON.stringify(negativeByte),
    JSON.stringify(overflowByte),
    JSON.stringify(floatByte),
    JSON.stringify(stringByte),
    JSON.stringify(nullByte),
    "[1, 2, 3",
    "{}",
    "null",
    `"${base58Key}"`,
  ];

  for (const bad of invalidInputs) {
    assert.equal(parseSecretKeyInput(bad), null, `Expected parseSecretKeyInput to return null for ${bad}`);
  }
});

test("publicKeyFromSecret matches Keypair.generate().publicKey.toBase58() and enforces 64-byte length", () => {
  for (let i = 0; i < 16; i++) {
    const kp = Keypair.generate();
    assert.equal(publicKeyFromSecret(kp.secretKey), kp.publicKey.toBase58());
    assert.equal(encodeSecretKey(kp.secretKey), base58(kp.secretKey));
  }

  // Verify leading-zero public key extraction as well
  const zeroPubSecret = new Uint8Array(64);
  zeroPubSecret[32] = 0;
  zeroPubSecret[33] = 0;
  zeroPubSecret[63] = 1;
  assert.equal(publicKeyFromSecret(zeroPubSecret), new PublicKey(zeroPubSecret.subarray(32, 64)).toBase58());

  for (const wrongLength of [0, 31, 32, 63, 65]) {
    assert.throws(() => publicKeyFromSecret(new Uint8Array(wrongLength)), Error);
    assert.throws(() => encodeSecretKey(new Uint8Array(wrongLength)), Error);
  }
});

test("instant wallet storage lifecycle handles SSR, create, import, load, export, validation, and clear safely", async () => {
  assert.equal(INSTANT_WALLET_ID, "blood-instant");
  assert.equal(INSTANT_STORAGE_KEY, "blood.instantWallet.v1");

  // SSR / no window safety
  assert.equal(typeof (globalThis as { window?: unknown }).window, "undefined");
  assert.equal(loadInstantWallet(), null);
  assert.equal(exportInstantSecretKey(), null);
  assert.doesNotThrow(() => clearInstantWallet());

  await withMockWindowStorage(async (backing) => {
    assert.equal(loadInstantWallet(), null);
    assert.equal(exportInstantSecretKey(), null);

    // Create & persist
    const created = await createInstantWallet();
    assert.equal(created.secret.length, 64);
    assert.equal(created.address, publicKeyFromSecret(created.secret));
    assert.equal(backing.get(INSTANT_STORAGE_KEY), encodeSecretKey(created.secret));

    const loaded = loadInstantWallet();
    assert.ok(loaded);
    assert.equal(loaded.address, created.address);
    assert.deepEqual(loaded.secret, created.secret);
    assert.equal(exportInstantSecretKey(), encodeSecretKey(created.secret));

    // Import valid Base58 key
    const external1 = Keypair.generate();
    const imported1 = await importInstantWallet(encodeSecretKey(external1.secretKey));
    assert.equal(imported1.address, external1.publicKey.toBase58());
    assert.deepEqual(imported1.secret, external1.secretKey);
    assert.equal(loadInstantWallet()?.address, external1.publicKey.toBase58());

    // Import valid JSON array key
    const external2 = Keypair.generate();
    const imported2 = await importInstantWallet(JSON.stringify(Array.from(external2.secretKey)));
    assert.equal(imported2.address, external2.publicKey.toBase58());
    assert.deepEqual(imported2.secret, external2.secretKey);
    assert.equal(exportInstantSecretKey(), encodeSecretKey(external2.secretKey));

    // Reject unparseable input with exact English error
    await assert.rejects(
      () => importInstantWallet("invalid-key"),
      { message: "Enter a valid 64-byte Solana private key (Base58 or JSON array)." },
    );

    // Reject tampered 64-byte key where public key does not match seed, preserving stored wallet
    const tampered = new Uint8Array(external2.secretKey);
    tampered[63] ^= 0x01;
    await assert.rejects(() => importInstantWallet(encodeSecretKey(tampered)), Error);
    assert.equal(loadInstantWallet()?.address, external2.publicKey.toBase58());

    // Corrupted localStorage returns null gracefully
    backing.set(INSTANT_STORAGE_KEY, "0OIl-corrupted");
    assert.equal(loadInstantWallet(), null);
    assert.equal(exportInstantSecretKey(), null);

    // Wrong-length localStorage returns null gracefully
    backing.set(INSTANT_STORAGE_KEY, external2.publicKey.toBase58());
    assert.equal(loadInstantWallet(), null);
    assert.equal(exportInstantSecretKey(), null);

    // Clear removes key
    clearInstantWallet();
    assert.equal(backing.has(INSTANT_STORAGE_KEY), false);
    assert.equal(loadInstantWallet(), null);
  });
});

test("signWithSecret cryptographically signs both legacy Transaction and VersionedTransaction", async () => {
  const kp = Keypair.generate();
  const recipient = Keypair.generate().publicKey;
  const recentBlockhash = Keypair.generate().publicKey.toBase58();

  const ix = SystemProgram.transfer({
    fromPubkey: kp.publicKey,
    toPubkey: recipient,
    lamports: 1_000_000,
  });

  // 1. Legacy Transaction
  const legacyTx = new Transaction({
    feePayer: kp.publicKey,
    recentBlockhash,
  }).add(ix);

  const signedLegacy = await signWithSecret(legacyTx, kp.secretKey);
  assert.equal(signedLegacy, legacyTx);
  assert.equal(signedLegacy.verifySignatures(), true);
  assert.ok(signedLegacy.signature);
  assert.equal(signedLegacy.signature.length, 64);
  assert.equal(
    verifyEd25519(signedLegacy.serializeMessage(), kp.publicKey.toBytes(), signedLegacy.signature),
    true,
  );

  // 2. VersionedTransaction (v0)
  const v0Message = new TransactionMessage({
    payerKey: kp.publicKey,
    recentBlockhash,
    instructions: [ix],
  }).compileToV0Message();
  const versionedTx = new VersionedTransaction(v0Message);

  const signedVersioned = await signWithSecret(versionedTx, kp.secretKey);
  assert.equal(signedVersioned, versionedTx);
  assert.equal(signedVersioned.signatures.length, 1);
  const sig0 = signedVersioned.signatures[0];
  assert.equal(sig0.length, 64);
  assert.equal(sig0.some((byte) => byte !== 0), true);
  assert.equal(
    verifyEd25519(signedVersioned.message.serialize(), kp.publicKey.toBytes(), sig0),
    true,
  );

  // 3. Reject unsupported transaction types
  await assert.rejects(
    () => signWithSecret({ fake: true }, kp.secretKey),
    { message: "Unsupported transaction type for instant signing." },
  );

  // 4. Reject invalid secret length
  await assert.rejects(
    () => signWithSecret(legacyTx, new Uint8Array(32)),
    Error,
  );
});
