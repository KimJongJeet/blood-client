import assert from "node:assert/strict";
import { createPublicKey, verify } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import * as nodeModule from "node:module";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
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
  checkTradeWalletStorage,
  clearTradeWalletStorageError,
  createEncryptedTradeWallet,
  createInstantWallet,
  decryptSecretKey,
  encodeSecretKey,
  encryptSecretKey,
  exportEncryptedBackup,
  exportInstantSecretKey,
  getStoredEncryptedEnvelope,
  getTradeWalletState,
  getTradeWalletStatus,
  hasLegacyPlaintextWallet,
  importEncryptedBackup,
  importEncryptedTradeWallet,
  importInstantWallet,
  INSTANT_STORAGE_KEY,
  INSTANT_WALLET_ID,
  LEGACY_INSTANT_STORAGE_KEY,
  loadInstantWallet,
  lockTradeWallet,
  migrateLegacyPlaintextWallet,
  MIN_PASSCODE_LENGTH,
  noteBackedUp,
  parseEncryptedEnvelope,
  parseEncryptedVault,
  parseSecretKeyInput,
  PBKDF2_ITERATIONS,
  publicKeyFromSecret,
  removeEncryptedTradeWallet,
  signWithSecret,
  switchTradeWallet,
  TradeWalletPasscodeError,
  TradeWalletStorageError,
  unlockTradeWallet,
} from "../src/lib/trade-wallet.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = resolve(__dirname, "..");
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

function verifyEd25519(message: Uint8Array, publicKeyBytes: Uint8Array, signature: Uint8Array): boolean {
  const der = Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(publicKeyBytes)]);
  const key = createPublicKey({ key: der, format: "der", type: "spki" });
  return verify(null, Buffer.from(message), key, Buffer.from(signature));
}

function withMockWindowStorage<T>(
  run: (backing: Map<string, string>, storage: Storage) => Promise<T> | T,
  options?: {
    origin?: string;
    storageOverride?: Partial<Storage>;
    denyStorageAccess?: boolean;
  },
): Promise<T> {
  const backing = new Map<string, string>();
  const baseStorage: Storage = {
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
  };

  const localStorageMock: Storage = {
    ...baseStorage,
    ...(options?.storageOverride ?? {}),
  };

  const origin = options?.origin ?? "https://bloodclient.app";
  const host = new URL(origin).host;
  const mockWindow: Record<string, unknown> = {
    location: { origin, host },
  };
  if (options?.denyStorageAccess) {
    Object.defineProperty(mockWindow, "localStorage", {
      get() {
        throw new Error("SecurityError: localStorage access denied");
      },
      configurable: true,
    });
  } else {
    mockWindow.localStorage = localStorageMock;
  }

  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const previousLocalStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "window", {
    value: mockWindow,
    configurable: true,
    writable: true,
  });
  if (options?.denyStorageAccess) {
    Object.defineProperty(globalThis, "localStorage", {
      get() {
        throw new Error("SecurityError: localStorage access denied");
      },
      configurable: true,
    });
  } else {
    Object.defineProperty(globalThis, "localStorage", {
      value: localStorageMock,
      configurable: true,
      writable: true,
    });
  }

  const restore = () => {
    lockTradeWallet();
    clearTradeWalletStorageError();
    if (previousWindow) {
      Object.defineProperty(globalThis, "window", previousWindow);
    } else {
      delete (globalThis as Record<string, unknown>).window;
    }
    if (previousLocalStorage) {
      Object.defineProperty(globalThis, "localStorage", previousLocalStorage);
    } else {
      delete (globalThis as Record<string, unknown>).localStorage;
    }
  };

  return Promise.resolve()
    .then(() => run(backing, localStorageMock))
    .finally(restore);
}

// ---------------------------------------------------------------------------
// 1. Base58 & Secret Key Parsing / Signing Primitives
// ---------------------------------------------------------------------------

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

  for (let i = 0; i < 16; i++) {
    const kp = Keypair.generate();
    assert.equal(base58(kp.publicKey.toBytes()), kp.publicKey.toBase58());
    assert.deepEqual(decodeBase58(kp.publicKey.toBase58()), kp.publicKey.toBytes());
    assert.deepEqual(decodeBase58(base58(kp.secretKey)), kp.secretKey);
  }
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
    kp.publicKey.toBase58(),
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

  for (const wrongLength of [0, 31, 32, 63, 65]) {
    assert.throws(() => publicKeyFromSecret(new Uint8Array(wrongLength)), Error);
    assert.throws(() => encodeSecretKey(new Uint8Array(wrongLength)), Error);
  }
});

test("signWithSecret signs legacy and VersionedTransaction and rejects locked/zeroed secret keys", async () => {
  const kp = Keypair.generate();
  const recipient = Keypair.generate().publicKey;
  const recentBlockhash = Keypair.generate().publicKey.toBase58();

  const ix = SystemProgram.transfer({
    fromPubkey: kp.publicKey,
    toPubkey: recipient,
    lamports: 1_000_000,
  });

  const legacyTx = new Transaction({ feePayer: kp.publicKey, recentBlockhash }).add(ix);
  const signedLegacy = await signWithSecret(legacyTx, kp.secretKey);
  assert.equal(signedLegacy.verifySignatures(), true);
  assert.ok(signedLegacy.signature);
  assert.equal(
    verifyEd25519(signedLegacy.serializeMessage(), kp.publicKey.toBytes(), signedLegacy.signature),
    true,
  );

  const v0Message = new TransactionMessage({
    payerKey: kp.publicKey,
    recentBlockhash,
    instructions: [ix],
  }).compileToV0Message();
  const versionedTx = new VersionedTransaction(v0Message);
  const signedVersioned = await signWithSecret(versionedTx, kp.secretKey);
  const sig0 = signedVersioned.signatures[0];
  assert.equal(verifyEd25519(signedVersioned.message.serialize(), kp.publicKey.toBytes(), sig0), true);

  // Zeroed buffer (as produced by lockTradeWallet) MUST be rejected.
  await assert.rejects(
    () => signWithSecret(legacyTx, new Uint8Array(64)),
    /locked/i,
  );
  await assert.rejects(
    () => signWithSecret({ fake: true }, kp.secretKey),
    { message: "Unsupported transaction type for instant signing." },
  );
  await assert.rejects(() => signWithSecret(legacyTx, new Uint8Array(32)), Error);
});

// ---------------------------------------------------------------------------
// 2. AES-256-GCM + PBKDF2-SHA256 Encryption, Lock/Unlock & Legacy Migration
// ---------------------------------------------------------------------------

test("AES-256-GCM + PBKDF2-SHA256 (210,000 iterations) encrypts/decrypts with random salt/IV and rejects wrong passcode or tampering", async () => {
  assert.equal(PBKDF2_ITERATIONS, 210_000);
  assert.equal(MIN_PASSCODE_LENGTH, 6);

  const kp = Keypair.generate();
  const passcode = "blood-vault-2026!";

  const env1 = await encryptSecretKey(kp.secretKey, passcode);
  const env2 = await encryptSecretKey(kp.secretKey, passcode);

  assert.equal(env1.version, 2);
  assert.equal(env1.publicKey, kp.publicKey.toBase58());
  assert.equal(env1.iterations, 210_000);
  assert.equal(Buffer.from(env1.saltB64, "base64").length, 16);
  assert.equal(Buffer.from(env1.ivB64, "base64").length, 12);
  // 64-byte plaintext + 16-byte AES-GCM authentication tag = 80 bytes
  assert.equal(Buffer.from(env1.ciphertextB64, "base64").length, 80);

  // Every encryption uses fresh random salt & IV, yielding unique ciphertext.
  assert.notEqual(env1.saltB64, env2.saltB64);
  assert.notEqual(env1.ivB64, env2.ivB64);
  assert.notEqual(env1.ciphertextB64, env2.ciphertextB64);

  // Envelope JSON NEVER contains plaintext secret key.
  const serialized = JSON.stringify(env1);
  assert.equal(serialized.includes(encodeSecretKey(kp.secretKey)), false);
  assert.ok(parseEncryptedEnvelope(serialized));

  // Correct passcode decrypts exact 64-byte keypair.
  const decrypted = await decryptSecretKey(env1, passcode);
  assert.deepEqual(decrypted, kp.secretKey);

  // Wrong passcode is rejected with TradeWalletPasscodeError.
  await assert.rejects(() => decryptSecretKey(env1, "wrong-passcode"), TradeWalletPasscodeError);

  // Too-short passcode (< 6 chars) is rejected on encrypt.
  await assert.rejects(() => encryptSecretKey(kp.secretKey, "12345"), TradeWalletPasscodeError);

  // Tampered ciphertext fails AES-GCM authentication tag verification.
  const ctBytes = Buffer.from(env1.ciphertextB64, "base64");
  ctBytes[0] ^= 0xff;
  await assert.rejects(
    () => decryptSecretKey({ ...env1, ciphertextB64: ctBytes.toString("base64") }, passcode),
    TradeWalletPasscodeError,
  );
});

test("encrypted trade wallet lifecycle: create, lock, unlock, wrong-passcode rejection, backup transfer, and never writing plaintext", async () => {
  assert.equal(INSTANT_WALLET_ID, "blood-instant");
  assert.equal(INSTANT_STORAGE_KEY, "blood.instantWallet.v2");
  assert.equal(LEGACY_INSTANT_STORAGE_KEY, "blood.instantWallet.v1");

  // SSR / no window safety
  assert.equal(typeof (globalThis as { window?: unknown }).window, "undefined");
  assert.equal(loadInstantWallet(), null);
  assert.equal(exportInstantSecretKey(), null);
  assert.equal(getTradeWalletStatus(), "empty");

  let exportedBackupForOriginTransfer = "";
  let createdAddress = "";
  let createdSecretBase58 = "";
  const passcode = "secure-pass-99";

  await withMockWindowStorage(async (backing) => {
    assert.equal(getTradeWalletStatus(), "empty");

    // Calling wrappers with empty/short or missing passcode MUST refuse and NEVER store plaintext.
    await assert.rejects(() => createInstantWallet(""), TradeWalletPasscodeError);
    await assert.rejects(
      () => (createInstantWallet as unknown as () => Promise<unknown>)(),
      TradeWalletPasscodeError,
    );
    await assert.rejects(
      () => importInstantWallet(encodeSecretKey(Keypair.generate().secretKey), "short"),
      TradeWalletPasscodeError,
    );
    await assert.rejects(
      () => (importInstantWallet as unknown as (input: string) => Promise<unknown>)(encodeSecretKey(Keypair.generate().secretKey)),
      TradeWalletPasscodeError,
    );
    assert.equal(backing.size, 0);

    // Create encrypted wallet
    const created = await createEncryptedTradeWallet(passcode);
    createdAddress = created.address;
    createdSecretBase58 = encodeSecretKey(created.secret);

    assert.equal(getTradeWalletStatus(), "unlocked");
    assert.equal(getTradeWalletState().origin, "https://bloodclient.app");
    assert.equal(loadInstantWallet()?.address, created.address);
    assert.equal(exportInstantSecretKey(), createdSecretBase58);

    // Verify localStorage stores ONLY the v2 JSON envelope (never plaintext secret).
    const storedRaw = backing.get(INSTANT_STORAGE_KEY);
    assert.ok(storedRaw);
    assert.equal(storedRaw.includes(createdSecretBase58), false);
    const parsed = parseEncryptedEnvelope(storedRaw);
    assert.ok(parsed);
    assert.equal(parsed.version, 2);
    assert.equal(parsed.publicKey, created.address);
    assert.equal(parsed.iterations, 210_000);
    assert.equal(getStoredEncryptedEnvelope()?.publicKey, created.address);

    exportedBackupForOriginTransfer = exportEncryptedBackup() ?? "";
    assert.equal(exportedBackupForOriginTransfer, storedRaw);

    // Lock wallet -> clears and zeroes in-memory secret!
    const liveRef = loadInstantWallet();
    assert.ok(liveRef);
    lockTradeWallet();
    assert.equal(getTradeWalletStatus(), "locked");
    assert.equal(loadInstantWallet(), null);
    assert.equal(exportInstantSecretKey(), null);
    // Previously cached buffer reference is zeroed in-place!
    assert.equal(liveRef.secret.every((b) => b === 0), true);

    // Wrong passcode fails while keeping wallet locked.
    await assert.rejects(() => unlockTradeWallet("bad-pass-00"), TradeWalletPasscodeError);
    assert.equal(getTradeWalletStatus(), "locked");
    assert.equal(loadInstantWallet(), null);

    // Correct passcode unlocks in memory and repopulates buffer cleanly.
    const unlocked = await unlockTradeWallet(passcode);
    assert.equal(getTradeWalletStatus(), "unlocked");
    assert.equal(unlocked.address, created.address);
    assert.deepEqual(unlocked.secret, created.secret);
    assert.equal(exportInstantSecretKey(), createdSecretBase58);

    // Import Base58 private key with passcode encrypts at rest and never stores plaintext.
    const ext = Keypair.generate();
    const extB58 = encodeSecretKey(ext.secretKey);
    const imported = await importEncryptedTradeWallet(extB58, "import-pass-42");
    assert.equal(imported.address, ext.publicKey.toBase58());
    const storedAfterImport = backing.get(INSTANT_STORAGE_KEY) ?? "";
    assert.equal(storedAfterImport.includes(extB58), false);
    assert.equal(parseEncryptedEnvelope(storedAfterImport)?.publicKey, ext.publicKey.toBase58());

    noteBackedUp([created.address]);
    removeEncryptedTradeWallet(ext.publicKey.toBase58());
    removeEncryptedTradeWallet(created.address);
    assert.equal(backing.size, 0);
    assert.equal(getTradeWalletStatus(), "empty");
  }, { origin: "https://bloodclient.app" });

  // Simulate moving encrypted backup across separate origin (screener.bloodclient.app).
  await withMockWindowStorage(async (backing) => {
    assert.equal(getTradeWalletState().origin, "https://screener.bloodclient.app");
    assert.equal(getTradeWalletStatus(), "empty");

    await assert.rejects(
      () => importEncryptedBackup(exportedBackupForOriginTransfer, "wrong-pass"),
      TradeWalletPasscodeError,
    );
    assert.equal(backing.size, 0);

    const restored = await importEncryptedTradeWallet(exportedBackupForOriginTransfer, passcode);
    assert.equal(restored.address, createdAddress);
    assert.equal(exportInstantSecretKey(), createdSecretBase58);
    assert.equal(getTradeWalletStatus(), "unlocked");
  }, { origin: "https://screener.bloodclient.app" });
});

test("legacy v1 unencrypted wallet is detected as legacy_unencrypted, migrated to AES-256-GCM, and plaintext wiped", async () => {
  const legacyKp = Keypair.generate();
  const legacyB58 = encodeSecretKey(legacyKp.secretKey);

  await withMockWindowStorage(async (backing) => {
    // Seed legacy v1 plaintext entry in localStorage.
    backing.set(LEGACY_INSTANT_STORAGE_KEY, legacyB58);

    assert.equal(hasLegacyPlaintextWallet(), true);
    assert.equal(getTradeWalletStatus(), "legacy_unencrypted");
    assert.equal(getTradeWalletState().publicKey, legacyKp.publicKey.toBase58());
    assert.equal(getTradeWalletState().envelopeVersion, 1);

    // Must refuse to silently expose or load unencrypted v1 key.
    assert.equal(loadInstantWallet(), null);
    assert.equal(exportInstantSecretKey(), null);

    // Migrate with passcode -> encrypts to v2, verifies persistence, and wipes v1 plaintext.
    const migrated = await migrateLegacyPlaintextWallet("migrate-pass-2026");
    assert.equal(migrated.address, legacyKp.publicKey.toBase58());
    assert.deepEqual(migrated.secret, legacyKp.secretKey);

    assert.equal(backing.has(LEGACY_INSTANT_STORAGE_KEY), false);
    assert.equal(hasLegacyPlaintextWallet(), false);
    assert.equal(getTradeWalletStatus(), "unlocked");

    const v2Raw = backing.get(INSTANT_STORAGE_KEY) ?? "";
    assert.equal(v2Raw.includes(legacyB58), false);
    const v2 = parseEncryptedEnvelope(v2Raw);
    assert.ok(v2);
    assert.equal(v2.publicKey, legacyKp.publicKey.toBase58());
    assert.equal(v2.iterations, 210_000);

    // Lock and re-unlock migrated wallet to verify end-to-end round-trip.
    lockTradeWallet();
    assert.equal(getTradeWalletStatus(), "locked");
    const unlocked = await unlockTradeWallet("migrate-pass-2026");
    assert.equal(unlocked.address, legacyKp.publicKey.toBase58());
    assert.deepEqual(unlocked.secret, legacyKp.secretKey);
  });
});

// ---------------------------------------------------------------------------
// 3. Storage Failure Guard (`TradeWalletStorageError`, never silently swallowed)
// ---------------------------------------------------------------------------

test("storage write failures and read-back verification mismatches throw TradeWalletStorageError and surface storageError", async () => {
  // 3a. QuotaExceededError / private-mode setItem throw
  await withMockWindowStorage(
    async () => {
      await assert.rejects(
        () => createEncryptedTradeWallet("passcode-123"),
        TradeWalletStorageError,
      );
      const state = getTradeWalletState();
      assert.ok(state.storageError);
      assert.match(state.storageError, /do not deposit funds/i);
      assert.equal(loadInstantWallet(), null);

      const probe = checkTradeWalletStorage();
      assert.equal(probe.ok, false);
    },
    {
      storageOverride: {
        setItem() {
          throw new Error("QuotaExceededError: storage disabled");
        },
      },
    },
  );

  // 3b. Silent-drop storage (setItem does not throw, but getItem returns null -> read-back mismatch!)
  await withMockWindowStorage(
    async () => {
      await assert.rejects(
        () => createEncryptedTradeWallet("passcode-123"),
        TradeWalletStorageError,
      );
      const state = getTradeWalletState();
      assert.ok(state.storageError);
      assert.match(state.storageError, /read-back|persist|do not deposit/i);
      assert.equal(loadInstantWallet(), null);
    },
    {
      storageOverride: {
        setItem() {
          // Intentionally drop write silently
        },
        getItem() {
          return null;
        },
      },
    },
  );

  // 3c. SecurityError when accessing window.localStorage getter itself
  await withMockWindowStorage(
    async () => {
      await assert.rejects(
        () => createEncryptedTradeWallet("passcode-123"),
        TradeWalletStorageError,
      );
      assert.match(getTradeWalletState().storageError ?? "", /denied|do not deposit/i);
    },
    { denyStorageAccess: true },
  );

  // 3d. Failed write during legacy migration preserves the legacy key rather than destroying it
  const legacyKp = Keypair.generate();
  const legacyB58 = encodeSecretKey(legacyKp.secretKey);
  let blockWrites = false;
  await withMockWindowStorage(
    async (backing) => {
      backing.set(LEGACY_INSTANT_STORAGE_KEY, legacyB58);
      blockWrites = true;
      await assert.rejects(
        () => migrateLegacyPlaintextWallet("migrate-pass-1"),
        TradeWalletStorageError,
      );
      // Legacy key must still be intact because v2 write failed!
      assert.equal(backing.get(LEGACY_INSTANT_STORAGE_KEY), legacyB58);
      assert.match(getTradeWalletState().storageError ?? "", /do not deposit/i);
    },
    {
      storageOverride: {
        setItem(key: string, value: string) {
          if (blockWrites) throw new Error("QuotaExceededError");
          // unused when blockWrites is true
          void key;
          void value;
        },
      },
    },
  );
});

// ---------------------------------------------------------------------------
// 4. `/api/tx/[signature]` Execution Verification & `proxy.ts` Image-Only Bot Preview
// ---------------------------------------------------------------------------

type TxRouteMocks = {
  seenByNode: (sig: string) => Promise<unknown>;
  readMarket: (path: string, ttl: number) => Promise<string | null>;
  readState: (path: string, ttl: number) => Promise<string | null>;
  bloodGetSignatureStatuses: (sigs: readonly string[]) => Promise<{
    value: Array<{
      slot: number;
      confirmations: number | null;
      err: unknown;
      confirmationStatus: "processed" | "confirmed" | "finalized" | null;
      status?: { Ok: null } | { Err: unknown };
      meta?: unknown;
      bloodUnverified?: boolean;
      verified?: boolean;
      executed?: boolean;
    } | null>;
    source: string;
    rpcCalls: number;
  }>;
  rpc: (method: string, ...params: unknown[]) => Promise<unknown>;
};

const activeTxMocks: TxRouteMocks = {
  seenByNode: async () => null,
  readMarket: async () => null,
  readState: async () => null,
  bloodGetSignatureStatuses: async () => ({ value: [null], source: "blood-svm", rpcCalls: 0 }),
  rpc: async () => null,
};

(globalThis as Record<string, unknown>).__BLOOD_TX_ROUTE_MOCKS__ = activeTxMocks;

type ResolveResult = { shortCircuit?: boolean; url: string };
type LoadResult = { shortCircuit?: boolean; format: string; source: string };
type SyncModuleHooks = {
  resolve?: (
    specifier: string,
    context: Record<string, unknown>,
    nextResolve: (specifier: string, context?: Record<string, unknown>) => ResolveResult,
  ) => ResolveResult;
  load?: (
    url: string,
    context: Record<string, unknown>,
    nextLoad: (url: string, context?: Record<string, unknown>) => LoadResult,
  ) => LoadResult;
};

const registerHooksFn = (
  nodeModule as unknown as { registerHooks?: (hooks: SyncModuleHooks) => void }
).registerHooks;

// Install synchronous ESM hook to resolve Next.js aliases (`@/*`, `next/server`) and mock server I/O for route & proxy tests.
registerHooksFn?.({
  resolve(specifier, context, nextResolve) {
    if (specifier === "server-only") {
      return { shortCircuit: true, url: "virtual:server-only" };
    }
    if (specifier === "next/server") {
      return { shortCircuit: true, url: "virtual:next-server" };
    }
    if (specifier === "@/lib/blood-chain") {
      return { shortCircuit: true, url: "virtual:blood-chain" };
    }
    if (specifier === "@/lib/courier") {
      return { shortCircuit: true, url: "virtual:courier" };
    }
    if (specifier === "@/lib/node") {
      return { shortCircuit: true, url: "virtual:node" };
    }
    if (specifier === "@/lib/pace") {
      return { shortCircuit: true, url: "virtual:pace" };
    }
    if (specifier === "@/lib/rpc") {
      return { shortCircuit: true, url: "virtual:rpc" };
    }
    if (specifier.startsWith("@/")) {
      const target = resolve(WEB_ROOT, "src", `${specifier.slice(2)}.ts`);
      return { shortCircuit: true, url: pathToFileURL(target).href };
    }
    if (
      specifier.startsWith("./") &&
      typeof context.parentURL === "string" &&
      context.parentURL.startsWith("file:") &&
      !specifier.endsWith(".ts") &&
      !specifier.endsWith(".tsx") &&
      !specifier.endsWith(".js")
    ) {
      const candidate = resolve(dirname(fileURLToPath(context.parentURL)), `${specifier}.ts`);
      if (existsSync(candidate)) {
        return { shortCircuit: true, url: pathToFileURL(candidate).href };
      }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "virtual:server-only") {
      return { shortCircuit: true, format: "module", source: "export {};" };
    }
    if (url === "virtual:next-server") {
      return {
        shortCircuit: true,
        format: "module",
        source: `
          export class NextResponse extends Response {
            static next() { return new NextResponse(null, { status: 200, headers: { "x-middleware-next": "1" } }); }
            static rewrite(u) { return new NextResponse(null, { status: 200, headers: { "x-middleware-rewrite": String(u) } }); }
            static redirect(u) { return new NextResponse(null, { status: 307, headers: { location: String(u) } }); }
          }
        `,
      };
    }
    if (url === "virtual:blood-chain") {
      return {
        shortCircuit: true,
        format: "module",
        source: `
          export const bloodGetSignatureStatuses = (sigs) => globalThis.__BLOOD_TX_ROUTE_MOCKS__.bloodGetSignatureStatuses(sigs);
        `,
      };
    }
    if (url === "virtual:courier") {
      return {
        shortCircuit: true,
        format: "module",
        source: `
          export const seenByNode = (sig) => globalThis.__BLOOD_TX_ROUTE_MOCKS__.seenByNode(sig);
        `,
      };
    }
    if (url === "virtual:node") {
      return {
        shortCircuit: true,
        format: "module",
        source: `
          export const readMarket = (path, ttl) => globalThis.__BLOOD_TX_ROUTE_MOCKS__.readMarket(path, ttl);
          export const readState = (path, ttl) => globalThis.__BLOOD_TX_ROUTE_MOCKS__.readState(path, ttl);
        `,
      };
    }
    if (url === "virtual:pace") {
      return {
        shortCircuit: true,
        format: "module",
        source: `export const isTooMuch = () => false;`,
      };
    }
    if (url === "virtual:rpc") {
      return {
        shortCircuit: true,
        format: "module",
        source: `
          export const refuse = (error, status) => Response.json({ error }, { status, headers: { "cache-control": "no-store" } });
          export const rpc = (method, ...params) => globalThis.__BLOOD_TX_ROUTE_MOCKS__.rpc(method, ...params);
        `,
      };
    }
    return nextLoad(url, context);
  },
});

const TEST_SIG = "5VERv8NMvzbJMEkV8xnrLkEaWRtSz9CosKDYjCJjBRnbJLgp8uirBgmQpjKhoR4tjF3ZpRzrFmBV6UjKdiSZkQUW";

test("/api/tx/[signature] NEVER returns 'done' for failed, meta:null, bloodUnverified, or unverified Blood Node/State transactions", async () => {
  const txRouteMod = await import(
    pathToFileURL(resolve(WEB_ROOT, "src/app/api/tx/[signature]/route.ts")).href
  );
  const GET = txRouteMod.GET as (
    request: Request,
    ctx: { params: Promise<{ signature: string }> },
  ) => Promise<Response>;

  const callTx = async () => {
    const res = await GET(new Request(`https://bloodclient.app/api/tx/${TEST_SIG}`), {
      params: Promise.resolve({ signature: TEST_SIG }),
    });
    return {
      status: res.status,
      headers: res.headers,
      body: (await res.json()) as { status?: string; error?: string; slot?: number; unverified?: boolean },
    };
  };

  // Case 1: Blood SVM reports err != null -> immediately "failed" (never "done")
  activeTxMocks.seenByNode = async () => ({ leaders: 3, slot: 350_000_001, ms: 210, over: false });
  activeTxMocks.readMarket = async () =>
    JSON.stringify({ tx: { sig: TEST_SIG, slot: 350_000_001, ok: false, err: { InstructionError: [0, { Custom: 6002 }] } } });
  activeTxMocks.readState = async () => null;
  activeTxMocks.bloodGetSignatureStatuses = async () => ({ value: [null], source: "blood-svm", rpcCalls: 0 });
  activeTxMocks.rpc = async () => {
    throw new Error("external RPC must never be called by /api/tx");
  };
  const c1 = await callTx();
  assert.equal(c1.status, 200);
  assert.equal(c1.body.status, "failed");
  assert.ok(c1.body.error);

  // Case 2: Blood SVM returns ok: false without detailed err -> still "failed" (never "done", never calls external RPC)
  activeTxMocks.readMarket = async () => JSON.stringify({ tx: { sig: TEST_SIG, slot: 350_000_002, ok: false } });
  const c2 = await callTx();
  assert.equal(c2.body.status, "failed");
  assert.notEqual(c2.body.status, "done");

  // Case 3: Blood SVM returns ok: true with meta: null (unverified!) -> "unknown" (never "done", never calls external RPC)
  activeTxMocks.readMarket = async () =>
    JSON.stringify({ tx: { sig: TEST_SIG, slot: 350_000_003, ok: true, meta: null } });
  activeTxMocks.bloodGetSignatureStatuses = async () => ({
    value: [{ slot: 350_000_003, confirmations: null, err: null, confirmationStatus: "confirmed" }],
    source: "blood-state",
    rpcCalls: 0,
  });
  const c3 = await callTx();
  assert.equal(c3.body.status, "unknown");
  assert.equal(c3.body.unverified, true);
  assert.equal(c3.headers.get("X-Blood-Verified"), "0");

  // Case 4: Blood SVM returns bloodUnverified: true -> "unknown" (unverified), NEVER "done"!
  activeTxMocks.readMarket = async () =>
    JSON.stringify({ tx: { sig: TEST_SIG, slot: 350_000_004, ok: true, bloodUnverified: true } });
  activeTxMocks.bloodGetSignatureStatuses = async () => ({
    value: [{ slot: 350_000_004, confirmations: null, err: null, confirmationStatus: "confirmed", bloodUnverified: true }],
    source: "blood-state",
    rpcCalls: 0,
  });
  const c4 = await callTx();
  assert.equal(c4.status, 200);
  assert.equal(c4.body.status, "unknown");
  assert.equal(c4.body.unverified, true);
  assert.equal(c4.headers.get("X-Blood-Verified"), "0");

  // Case 5: Blood State `/state/tx` returns execVerified: true with err != null -> "failed" (NEVER "done"!)
  activeTxMocks.readMarket = async () => null;
  activeTxMocks.readState = async () =>
    JSON.stringify({
      signature: TEST_SIG,
      slot: 350_000_005,
      execVerified: true,
      err: { InstructionError: [0, { Custom: 1 }] },
      logs: ["Program log: insufficient funds"],
    });
  activeTxMocks.bloodGetSignatureStatuses = async () => ({ value: [null], source: "blood-state", rpcCalls: 0 });
  const c5 = await callTx();
  assert.equal(c5.body.status, "failed");
  assert.match(c5.body.error ?? "", /not enough|wallet/i);

  // Case 6: Blood Node/State claims confirmed without execVerified -> "unknown" (NEVER "done"!)
  activeTxMocks.readState = async () =>
    JSON.stringify({ signature: TEST_SIG, slot: 350_000_006, execVerified: false, meta: null });
  activeTxMocks.bloodGetSignatureStatuses = async () => ({
    value: [{ slot: 350_000_006, confirmations: null, err: null, confirmationStatus: "confirmed" }],
    source: "blood-node",
    rpcCalls: 0,
  });
  const c6 = await callTx();
  assert.equal(c6.body.status, "unknown");
  assert.equal(c6.body.unverified, true);
  assert.equal(c6.headers.get("X-Blood-Verified"), "0");

  // Case 7: Blood Chain returns err != null directly -> "failed" immediately
  activeTxMocks.readState = async () => null;
  activeTxMocks.bloodGetSignatureStatuses = async () => ({
    value: [{ slot: 350_000_007, confirmations: null, err: "BlockhashNotFound", confirmationStatus: "confirmed" }],
    source: "blood-svm",
    rpcCalls: 0,
  });
  const c7 = await callTx();
  assert.equal(c7.body.status, "failed");

  // Case 8: Unverified Blood SVM `{ ok: true }` without verified/executed/meta proof -> "unknown" (NEVER "done"!)
  activeTxMocks.readMarket = async () => JSON.stringify({ tx: { sig: TEST_SIG, slot: 350_000_008, ok: true } });
  activeTxMocks.bloodGetSignatureStatuses = async () => ({ value: [null], source: "blood-svm", rpcCalls: 0 });
  const c8 = await callTx();
  assert.equal(c8.body.status, "unknown");

  // Case 9: Blood State `/state/tx` explicitly confirms execVerified: true, ok: true, err: null -> "done" with X-Blood-Verified: 1 at 0 external RPC
  activeTxMocks.readMarket = async () => null;
  activeTxMocks.readState = async () =>
    JSON.stringify({ signature: TEST_SIG, slot: 350_000_009, execVerified: true, ok: true, err: null });
  activeTxMocks.bloodGetSignatureStatuses = async () => ({ value: [null], source: "blood-state", rpcCalls: 0 });
  const c9 = await callTx();
  assert.equal(c9.body.status, "done");
  assert.equal(c9.body.slot, 350_000_009);
  assert.equal(c9.headers.get("X-Blood-Verified"), "1");

  // Case 10: Blood SVM explicitly verified execution (ok: true, executed: true, meta: { err: null }) -> "done" at 0 RPC
  activeTxMocks.readMarket = async () =>
    JSON.stringify({ tx: { sig: TEST_SIG, slot: 350_000_010, ok: true, executed: true, meta: { err: null } } });
  activeTxMocks.readState = async () => null;
  const c10 = await callTx();
  assert.equal(c10.body.status, "done");
  assert.equal(c10.headers.get("X-Blood-Source"), "blood-svm");
  assert.equal(c10.headers.get("X-Blood-Rpc-Calls"), "0");
  assert.equal(c10.headers.get("X-Blood-Verified"), "1");
});

test("proxy.ts answers preview bots with ONLY image tags (og:image + twitter:image) and ZERO title, description, or site_name", async () => {
  const proxyMod = await import(pathToFileURL(resolve(WEB_ROOT, "src/proxy.ts")).href);
  const proxy = proxyMod.proxy as (request: {
    headers: Headers;
    nextUrl: URL & { clone(): URL };
  }) => Response;

  const bots = [
    "Twitterbot/1.0",
    "TelegramBot (like TwitterBot)",
    "Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)",
    "Slackbot-LinkExpanding 1.0",
  ];
  const routes = [
    { url: "https://bloodclient.app/", host: "bloodclient.app" },
    { url: "https://bloodclient.app/rpc", host: "bloodclient.app" },
    { url: "https://bloodclient.app/screener/So11111111111111111111111111111111111111112", host: "bloodclient.app" },
    { url: "https://screener.bloodclient.app/So11111111111111111111111111111111111111112", host: "screener.bloodclient.app" },
    { url: "https://bloodclient.app/explorer/address/7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU", host: "bloodclient.app" },
  ];

  for (const ua of bots) {
    for (const route of routes) {
      const nextUrl = Object.assign(new URL(route.url), {
        clone() {
          return new URL(route.url);
        },
      });
      const res = proxy({
        headers: new Headers({ "user-agent": ua, host: route.host }),
        nextUrl,
      });
      const html = await res.text();

      assert.match(html, /<meta property="og:image" content="https:\/\/bloodclient\.app\/og\.jpg\?v=9">/);
      assert.match(html, /<meta property="og:image:type" content="image\/jpeg">/);
      assert.match(html, /<meta property="og:image:width" content="1200">/);
      assert.match(html, /<meta property="og:image:height" content="630">/);
      assert.match(html, /<meta name="twitter:card" content="summary_large_image">/);
      assert.match(html, /<meta name="twitter:image" content="https:\/\/bloodclient\.app\/og\.jpg\?v=9">/);

      // STRICT: zero title, description, site_name, or <title> tag!
      assert.doesNotMatch(html, /og:site_name/i);
      assert.doesNotMatch(html, /og:title/i);
      assert.doesNotMatch(html, /og:description/i);
      assert.doesNotMatch(html, /twitter:title/i);
      assert.doesNotMatch(html, /twitter:description/i);
      assert.doesNotMatch(html, /<title\b/i);
    }
  }
});

test("next.config.ts sets required HTTP security headers, /swap redirects cleanly, and trade components enforce >=12px text with zero emojis", async () => {
  const nextCfgMod = await import(pathToFileURL(resolve(WEB_ROOT, "next.config.ts")).href);
  const nextConfig = nextCfgMod.default as {
    headers?: () => Promise<Array<{ source: string; headers: Array<{ key: string; value: string }> }>>;
  };
  assert.equal(typeof nextConfig.headers, "function");

  const rules = await nextConfig.headers!();
  assert.ok(rules.length >= 1);
  const headerMap = new Map(rules[0].headers.map((h) => [h.key, h.value]));

  assert.equal(headerMap.get("X-Frame-Options"), "DENY");
  assert.equal(headerMap.get("X-Content-Type-Options"), "nosniff");
  assert.equal(headerMap.get("Referrer-Policy"), "strict-origin-when-cross-origin");
  assert.equal(headerMap.get("Permissions-Policy"), "camera=(), microphone=(), geolocation=()");
  assert.equal(headerMap.get("Strict-Transport-Security"), "max-age=63072000; includeSubDomains; preload");

  const csp = headerMap.get("Content-Security-Policy") ?? "";
  assert.ok(csp.includes("default-src 'self'"));
  assert.ok(csp.includes("frame-ancestors 'none'"));
  assert.ok(csp.includes("base-uri 'self'"));
  assert.ok(csp.includes("object-src 'none'"));
  assert.ok(csp.includes("https://rpc.bloodclient.app"));
  assert.ok(csp.includes("wss://rpc.bloodclient.app"));
  assert.ok(!csp.includes("helius-rpc.com"), "CSP must not allow external Helius endpoints");
  assert.ok(!csp.includes("jup.ag"), "CSP must not allow external Jupiter endpoints");

  // /swap page exists and redirects to "/"
  const swapPagePath = resolve(WEB_ROOT, "src/app/swap/page.tsx");
  assert.equal(existsSync(swapPagePath), true);
  const swapSrc = readFileSync(swapPagePath, "utf8");
  assert.match(swapSrc, /redirect\s*\(/);

  // Trade components: zero emojis and no font sizes smaller than 12px
  const tradeDir = resolve(WEB_ROOT, "src/components/trade");
  const emojiRe = /\p{Extended_Pictographic}/u;
  const sub12pxRe = /text-\[(?:max\()?(?:[0-9]|1[01])(?:\.\d+)?px/g;
  for (const file of readdirSync(tradeDir)) {
    if (!file.endsWith(".ts") && !file.endsWith(".tsx")) continue;
    const content = readFileSync(resolve(tradeDir, file), "utf8");
    assert.equal(emojiRe.exec(content), null, `${file} must contain zero emojis`);
    assert.equal(sub12pxRe.exec(content), null, `${file} must not contain font sizes below 12px`);
  }
});

// ---------------------------------------------------------------------------
// 5. Item 1 Regression Tests (1a, 1b, 1c, 1d)
// ---------------------------------------------------------------------------

test("1a: single state owner — importing, creating, or switching to wallet B immediately replaces active wallet A in wallet store and signer", async () => {
  const walletMod = await import(pathToFileURL(resolve(WEB_ROOT, "src/lib/wallet.ts")).href);
  const {
    enableInstantWallet,
    signInstantTransaction,
    signTransaction,
    signTransactions,
    wallet,
  } = walletMod as typeof import("../src/lib/wallet.ts");

  await withMockWindowStorage(async () => {
    // 1. Activate wallet A
    const walletA = await createEncryptedTradeWallet("passcode-A1");
    const enabledA = await enableInstantWallet();
    assert.equal(enabledA, walletA.address);
    assert.equal(wallet.get().address, walletA.address);
    assert.equal(wallet.get().instantAddress, walletA.address);
    assert.equal(wallet.get().instant, true);

    const recipient = Keypair.generate().publicKey;
    const blockhash = Keypair.generate().publicKey.toBase58();
    const makeTx = (payerBase58: string) =>
      new Transaction({ feePayer: new PublicKey(payerBase58), recentBlockhash: blockhash }).add(
        SystemProgram.transfer({
          fromPubkey: new PublicKey(payerBase58),
          toPubkey: recipient,
          lamports: 100_000,
        }),
      );

    const signedByA = await signTransaction(makeTx(walletA.address));
    assert.equal(signedByA.verifySignatures(), true);
    assert.equal(
      verifyEd25519(signedByA.serializeMessage(), decodeBase58(walletA.address), signedByA.signature!),
      true,
    );

    // 2. Import wallet B while wallet A is active (exact TradeWalletVault sequence)
    const kpB = Keypair.generate();
    const walletB = await importEncryptedTradeWallet(encodeSecretKey(kpB.secretKey), "passcode-B2");
    const enabledB = await enableInstantWallet();

    // Header, Fund, Deposit, and wallet store MUST immediately reflect B (never stale A)
    assert.equal(enabledB, walletB.address);
    assert.equal(wallet.get().address, walletB.address);
    assert.equal(wallet.get().instantAddress, walletB.address);
    assert.equal(wallet.get().instant, true);

    // Signers MUST immediately sign with B (never stale A)
    const signedByB = await signTransaction(makeTx(walletB.address));
    assert.equal(signedByB.verifySignatures(), true);
    assert.equal(
      verifyEd25519(signedByB.serializeMessage(), kpB.publicKey.toBytes(), signedByB.signature!),
      true,
    );

    const instantSignedByB = await signInstantTransaction(makeTx(walletB.address));
    assert.equal(instantSignedByB.verifySignatures(), true);
    assert.equal(
      verifyEd25519(instantSignedByB.serializeMessage(), kpB.publicKey.toBytes(), instantSignedByB.signature!),
      true,
    );

    const [batchSignedByB] = await signTransactions([makeTx(walletB.address)]);
    assert.equal(batchSignedByB.verifySignatures(), true);
    assert.equal(
      verifyEd25519(batchSignedByB.serializeMessage(), kpB.publicKey.toBytes(), batchSignedByB.signature!),
      true,
    );

    // 3. Creating wallet C while B is active MUST immediately replace B everywhere (even without calling enableInstantWallet again)
    const walletC = await createEncryptedTradeWallet("passcode-C3");
    assert.equal(wallet.get().address, walletC.address);
    assert.equal(wallet.get().instantAddress, walletC.address);
    const signedByC = await signTransaction(makeTx(walletC.address));
    assert.equal(
      verifyEd25519(signedByC.serializeMessage(), decodeBase58(walletC.address), signedByC.signature!),
      true,
    );

    // 4. Locking the vault MUST immediately revoke active signing and never sign with a stale cached key
    lockTradeWallet();
    assert.equal(wallet.get().instantAddress, null);
    assert.equal(wallet.get().instant, false);
    await assert.rejects(() => signInstantTransaction(makeTx(walletC.address)), /locked|unlock|create/i);
  });
});

test("1b: multi-wallet vault NEVER silently overwrites an existing wallet and NEVER deletes legacy v1 for a different address", async () => {
  const walletMod = await import(pathToFileURL(resolve(WEB_ROOT, "src/lib/wallet.ts")).href);
  const { wallet } = walletMod as typeof import("../src/lib/wallet.ts");

  await withMockWindowStorage(async (backing) => {
    // 1. Seed a legacy v1 plaintext wallet V1
    const legacyKp = Keypair.generate();
    const legacyAddr = legacyKp.publicKey.toBase58();
    const legacyB58 = encodeSecretKey(legacyKp.secretKey);
    backing.set(LEGACY_INSTANT_STORAGE_KEY, legacyB58);

    // 2. Creating a NEW wallet A must NOT delete legacy v1 (different address!)
    const walletA = await createEncryptedTradeWallet("pass-A-111");
    assert.equal(
      backing.has(LEGACY_INSTANT_STORAGE_KEY),
      true,
      "Creating a new wallet must NEVER delete a legacy v1 key with a different address",
    );
    assert.equal(
      publicKeyFromSecret(parseSecretKeyInput(backing.get(LEGACY_INSTANT_STORAGE_KEY) ?? "")!),
      legacyAddr,
    );

    // 3. Importing a DIFFERENT wallet B must NOT overwrite wallet A AND must NOT delete legacy v1
    const kpB = Keypair.generate();
    const walletB = await importEncryptedTradeWallet(encodeSecretKey(kpB.secretKey), "pass-B-222");
    assert.equal(
      backing.has(LEGACY_INSTANT_STORAGE_KEY),
      true,
      "Importing a different wallet must NEVER delete a legacy v1 key with a different address",
    );
    assert.equal(
      publicKeyFromSecret(parseSecretKeyInput(backing.get(LEGACY_INSTANT_STORAGE_KEY) ?? "")!),
      legacyAddr,
    );

    // 4. Importing an encrypted backup for wallet C must preserve A, B, AND legacy v1
    const kpC = Keypair.generate();
    const envC = await encryptSecretKey(kpC.secretKey, "pass-C-333");
    const walletC = await importEncryptedBackup(JSON.stringify(envC), "pass-C-333");
    assert.equal(
      backing.has(LEGACY_INSTANT_STORAGE_KEY),
      true,
      "Importing an encrypted backup for another wallet must NEVER delete legacy v1",
    );
    assert.equal(
      publicKeyFromSecret(parseSecretKeyInput(backing.get(LEGACY_INSTANT_STORAGE_KEY) ?? "")!),
      legacyAddr,
    );

    // Verify all 3 encrypted wallets (A, B, C) are preserved in storage
    const storedVault = parseEncryptedVault(backing.get(INSTANT_STORAGE_KEY));
    assert.ok(storedVault, "Vault should persist multi-wallet version 3 format");
    assert.equal(storedVault.version, 3);
    assert.equal(storedVault.activePublicKey, walletC.address);
    const storedPubkeys = new Set(storedVault.wallets.map((entry) => entry.publicKey));
    assert.equal(storedPubkeys.has(walletA.address), true, "Wallet A must be preserved in vault");
    assert.equal(storedPubkeys.has(walletB.address), true, "Wallet B must be preserved in vault");
    assert.equal(storedPubkeys.has(walletC.address), true, "Wallet C must be preserved in vault");

    // 5. Migrating legacy v1 encrypts V1 into the vault, preserves A/B/C, AND ONLY NOW deletes v1
    const migratedV1 = await migrateLegacyPlaintextWallet("pass-V1-444");
    assert.equal(migratedV1.address, legacyAddr);
    assert.equal(backing.has(LEGACY_INSTANT_STORAGE_KEY), false, "Legacy v1 deleted after same address verified in vault");

    const vaultAfterMigrate = parseEncryptedVault(backing.get(INSTANT_STORAGE_KEY));
    assert.ok(vaultAfterMigrate);
    const allPubkeys = new Set(vaultAfterMigrate.wallets.map((entry) => entry.publicKey));
    assert.equal(allPubkeys.size, 4);
    assert.equal(allPubkeys.has(walletA.address), true);
    assert.equal(allPubkeys.has(walletB.address), true);
    assert.equal(allPubkeys.has(walletC.address), true);
    assert.equal(allPubkeys.has(legacyAddr), true);

    // 6. Switch back to wallet A -> wallet A still decrypts cleanly and becomes active everywhere
    const unlockedA = await switchTradeWallet(walletA.address, "pass-A-111");
    assert.equal(unlockedA.address, walletA.address);
    assert.deepEqual(unlockedA.secret, walletA.secret);
    assert.equal(getTradeWalletState().publicKey, walletA.address);
    assert.equal(wallet.get().instantAddress, walletA.address);

    // 7. Removing ONE wallet (wallet B) leaves A, C, and V1 completely untouched
    noteBackedUp([walletB.address]);
    removeEncryptedTradeWallet(walletB.address);
    const vaultAfterRemove = parseEncryptedVault(backing.get(INSTANT_STORAGE_KEY));
    assert.ok(vaultAfterRemove);
    assert.equal(vaultAfterRemove.wallets.length, 3);
    assert.equal(vaultAfterRemove.wallets.some((w) => w.publicKey === walletB.address), false);
    assert.equal(vaultAfterRemove.wallets.some((w) => w.publicKey === walletA.address), true);
    assert.equal(vaultAfterRemove.wallets.some((w) => w.publicKey === walletC.address), true);
    assert.equal(vaultAfterRemove.wallets.some((w) => w.publicKey === legacyAddr), true);
  });

  // 8. Importing the exact same key as legacy v1 encrypts it, verifies read-back, and cleans up v1
  await withMockWindowStorage(async (backing) => {
    const sameKp = Keypair.generate();
    const sameB58 = encodeSecretKey(sameKp.secretKey);
    backing.set(LEGACY_INSTANT_STORAGE_KEY, sameB58);
    const imported = await importEncryptedTradeWallet(sameB58, "same-key-pass");
    assert.equal(imported.address, sameKp.publicKey.toBase58());
    assert.equal(backing.has(LEGACY_INSTANT_STORAGE_KEY), false);
    assert.equal(parseEncryptedEnvelope(backing.get(INSTANT_STORAGE_KEY))?.publicKey, sameKp.publicKey.toBase58());
  });

  // 9. Backwards-compatible upgrade from a single stored v2 envelope preserves the v2 wallet when importing another
  await withMockWindowStorage(async (backing) => {
    const kpOld = Keypair.generate();
    const envOld = await encryptSecretKey(kpOld.secretKey, "old-pass-1");
    backing.set(INSTANT_STORAGE_KEY, JSON.stringify(envOld));

    const kpNew = Keypair.generate();
    await importEncryptedTradeWallet(encodeSecretKey(kpNew.secretKey), "new-pass-2");

    // Both old v2 wallet and new wallet MUST exist and be unlockable
    const restoredOld = await unlockTradeWallet("old-pass-1", kpOld.publicKey.toBase58());
    assert.equal(restoredOld.address, kpOld.publicKey.toBase58());
    assert.deepEqual(restoredOld.secret, kpOld.secretKey);
  });
});

test("1c & 1d: passcode is required at compile time, vault form is exposed in Connect modal and InstantWalletPanel without overflow, and unrecoverable passcode warning is present", () => {
  const tradeWalletSrc = readFileSync(resolve(WEB_ROOT, "src/lib/trade-wallet.ts"), "utf8");
  const walletLibSrc = readFileSync(resolve(WEB_ROOT, "src/lib/wallet.ts"), "utf8");
  const walletButtonSrc = readFileSync(resolve(WEB_ROOT, "src/components/wallet/WalletButton.tsx"), "utf8");
  const instantPanelSrc = readFileSync(resolve(WEB_ROOT, "src/components/wallet/InstantWalletPanel.tsx"), "utf8");
  const vaultSrc = readFileSync(resolve(WEB_ROOT, "src/components/trade/TradeWalletVault.tsx"), "utf8");
  const tradeBoxSrc = readFileSync(resolve(WEB_ROOT, "src/components/market/TradeBox.tsx"), "utf8");
  const quickBuySrc = readFileSync(resolve(WEB_ROOT, "src/components/screener/QuickBuy.tsx"), "utf8");

  // 1c-i: Required passcode parameter (no optional `?`) on createInstantWallet & importInstantWallet
  assert.match(tradeWalletSrc, /export async function createInstantWallet\s*\(\s*passcode:\s*string\s*\)/);
  assert.match(
    tradeWalletSrc,
    /export async function importInstantWallet\s*\(\s*input:\s*string\s*,\s*passcode:\s*string\s*\)/,
  );
  // wallet.ts must NOT cache a stale `let instantRecord` or call passcode-less createInstantWallet()
  assert.doesNotMatch(walletLibSrc, /let instantRecord\b/);
  assert.doesNotMatch(walletLibSrc, /createInstantWallet\s*\(\s*\)/);
  assert.match(
    walletLibSrc,
    /export async function importAndEnableInstantWallet\s*\(\s*secretInput:\s*string\s*,\s*passcode:\s*string\s*\)/,
  );

  // 1c-ii: Full encrypted TradeWalletVault rendered inside Connect modal (WalletButton) AND InstantWalletPanel
  assert.match(walletButtonSrc, /<TradeWalletVault\b/);
  assert.match(instantPanelSrc, /<TradeWalletVault\b/);
  // WalletButton and InstantWalletPanel must NOT call passcode-less importAndEnableInstantWallet(trimmed)
  assert.doesNotMatch(instantPanelSrc, /importAndEnableInstantWallet\s*\(\s*trimmed\s*\)/);
  // TradeBox (coin pages) and QuickBuy (screener.bloodclient.app) subscribe to trade-wallet vault state
  assert.match(tradeBoxSrc, /subscribeTradeWallet/);
  assert.match(quickBuySrc, /subscribeTradeWallet/);

  // 1c-iii: Error wrapping & horizontal overflow protection in modal components
  assert.match(walletButtonSrc, /overflow-x-hidden/);
  assert.match(walletButtonSrc, /break-words/);
  assert.match(walletButtonSrc, /whitespace-normal/);
  assert.match(instantPanelSrc, /overflow-x-hidden/);
  assert.match(instantPanelSrc, /break-words/);
  assert.match(vaultSrc, /overflow-x-hidden/);
  assert.match(vaultSrc, /break-words/);

  // 1d: Plain-English unrecoverable passcode warning where passcode is set & beside backup button
  assert.match(vaultSrc, /lost passcode cannot be recovered/i);
  assert.match(vaultSrc, /save your backup before depositing/i);

  // Global UI rules across all wallet & trade components: zero emojis, >=12px text
  const emojiRe = /\p{Extended_Pictographic}/u;
  const sub12pxRe = /text-\[(?:max\()?(?:[0-9]|1[01])(?:\.\d+)?px/g;
  for (const dir of [resolve(WEB_ROOT, "src/components/wallet"), resolve(WEB_ROOT, "src/components/trade")]) {
    for (const file of readdirSync(dir)) {
      if (!file.endsWith(".ts") && !file.endsWith(".tsx")) continue;
      const content = readFileSync(resolve(dir, file), "utf8");
      assert.equal(emojiRe.exec(content), null, `${file} must contain zero emojis`);
      assert.equal(sub12pxRe.exec(content), null, `${file} must not contain font sizes below 12px`);
    }
  }
});
