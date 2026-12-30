import { base58, decodeBase58 } from "./base58.ts";

export const INSTANT_WALLET_ID = "blood-instant";
export const INSTANT_STORAGE_KEY = "blood.instantWallet.v2";
export const LEGACY_INSTANT_STORAGE_KEY = "blood.instantWallet.v1";

export const PBKDF2_ITERATIONS = 210_000;
export const MIN_PASSCODE_LENGTH = 6;
export const UNRECOVERABLE_PASSCODE_WARNING =
  "A lost passcode cannot be recovered — save your backup before depositing.";

const SALT_BYTES = 16;
const IV_BYTES = 12;
const GCM_TAG_BYTES = 16;
const SECRET_KEY_BYTES = 64;
const PUBLIC_KEY_OFFSET = 32;
const STORAGE_PROBE_KEY = "blood.instantWallet.storageProbe";
const INVALID_SECRET_INPUT_ERROR = "Enter a valid 64-byte Solana private key (Base58 or JSON array).";
const PASSCODE_MIN_ERROR = `Passcode must be at least ${MIN_PASSCODE_LENGTH} characters.`;
const WRONG_PASSCODE_ERROR = "Incorrect passcode or corrupted encrypted wallet data.";

export type InstantWalletRecord = {
  address: string;
  secret: Uint8Array;
};

export interface EncryptedWalletEnvelope {
  version: 2;
  publicKey: string;
  saltB64: string;
  ivB64: string;
  ciphertextB64: string;
  iterations: number;
}

export interface EncryptedWalletVault {
  version: 3;
  activePublicKey: string;
  wallets: EncryptedWalletEnvelope[];
}

export interface TradeWalletSummary {
  publicKey: string;
  isActive: boolean;
  isUnlocked: boolean;
}

export type TradeWalletStatus = "empty" | "legacy_unencrypted" | "locked" | "unlocked";

export interface TradeWalletStateSnapshot {
  status: TradeWalletStatus;
  publicKey: string | null;
  origin: string | null;
  storageError: string | null;
  envelopeVersion: 1 | 2 | 3 | null;
  wallets: readonly TradeWalletSummary[];
  legacyPublicKey: string | null;
}

const EMPTY_WALLETS: readonly TradeWalletSummary[] = Object.freeze([]);

export const SERVER_TRADE_WALLET_STATE: TradeWalletStateSnapshot = Object.freeze({
  status: "empty",
  publicKey: null,
  origin: null,
  storageError: null,
  envelopeVersion: null,
  wallets: EMPTY_WALLETS,
  legacyPublicKey: null,
});

/** Thrown when browser storage cannot persist or read back the encrypted trade wallet vault. */
export class TradeWalletStorageError extends Error {
  readonly code: "TRADE_WALLET_STORAGE_ERROR";
  readonly cause?: unknown;

  constructor(message: string, cause?: unknown) {
    super(message);
    this.name = "TradeWalletStorageError";
    this.code = "TRADE_WALLET_STORAGE_ERROR";
    this.cause = cause;
  }
}

/** Thrown when a passcode is missing, too short, or fails AES-256-GCM authentication. */
export class TradeWalletPasscodeError extends Error {
  readonly code: "TRADE_WALLET_PASSCODE_ERROR";

  constructor(message: string) {
    super(message);
    this.name = "TradeWalletPasscodeError";
    this.code = "TRADE_WALLET_PASSCODE_ERROR";
  }
}

// Decrypted secret key material is kept ONLY in module memory while unlocked.
let unlockedRecord: InstantWalletRecord | null = null;
// Tracks the last handed-out buffer so lockTradeWallet() zeroes it in place even if a caller cached a reference.
let sessionBuffer: { address: string; buffer: Uint8Array } | null = null;
let lastStorageError: string | null = null;

const listeners = new Set<() => void>();
let cachedSnapshot: TradeWalletStateSnapshot = SERVER_TRADE_WALLET_STATE;

function notifyListeners(): void {
  refreshSnapshot();
  for (const listener of listeners) listener();
}

function getWebCrypto(): Crypto {
  const cryptoObj = globalThis.crypto;
  if (!cryptoObj || !cryptoObj.subtle || typeof cryptoObj.getRandomValues !== "function") {
    throw new Error("WebCrypto AES-256-GCM is unavailable in this environment.");
  }
  return cryptoObj;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function bytesToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== "undefined") {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
  }
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array | null {
  if (typeof b64 !== "string" || b64.length === 0 || b64.length % 4 !== 0) return null;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) return null;
  try {
    if (typeof Buffer !== "undefined") {
      const buf = Buffer.from(b64, "base64");
      return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    }
    const binary = atob(b64);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      out[i] = binary.charCodeAt(i);
    }
    return out;
  } catch {
    return null;
  }
}

function getCurrentOrigin(): string | null {
  if (typeof window === "undefined") return null;
  try {
    const origin = window.location?.origin;
    if (typeof origin === "string" && origin.length > 0 && origin !== "null") return origin;
    const host = window.location?.host;
    return typeof host === "string" && host.length > 0 ? host : null;
  } catch {
    return null;
  }
}

function getStorageOrNull(): Storage | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage ?? null;
  } catch {
    return null;
  }
}

function requireStorage(): Storage {
  if (typeof window === "undefined") {
    const msg = "Browser localStorage is unavailable outside a browser context. Do not deposit funds until storage works.";
    lastStorageError = msg;
    notifyListeners();
    throw new TradeWalletStorageError(msg);
  }
  let storage: Storage | undefined;
  try {
    storage = window.localStorage;
  } catch (err) {
    const msg =
      "Browser localStorage access was denied (private browsing or site data disabled). Do not deposit funds until storage is enabled or your key is backed up.";
    lastStorageError = msg;
    notifyListeners();
    throw new TradeWalletStorageError(msg, err);
  }
  if (!storage) {
    const msg =
      "Browser localStorage is unavailable. Do not deposit funds until storage is enabled or your key is backed up.";
    lastStorageError = msg;
    notifyListeners();
    throw new TradeWalletStorageError(msg);
  }
  return storage;
}

function clearUnlockedInMemory(): void {
  if (unlockedRecord) {
    unlockedRecord.secret.fill(0);
    unlockedRecord = null;
  }
  if (sessionBuffer) {
    sessionBuffer.buffer.fill(0);
  }
}

function setUnlockedInMemory(address: string, secretBytes: Uint8Array): InstantWalletRecord {
  const copy = new Uint8Array(SECRET_KEY_BYTES);
  copy.set(secretBytes);

  if (sessionBuffer && sessionBuffer.address === address) {
    sessionBuffer.buffer.set(copy);
    copy.fill(0);
    unlockedRecord = { address, secret: sessionBuffer.buffer };
  } else {
    if (sessionBuffer) sessionBuffer.buffer.fill(0);
    sessionBuffer = { address, buffer: copy };
    unlockedRecord = { address, secret: copy };
  }

  return { address, secret: new Uint8Array(unlockedRecord.secret) };
}

function validatePasscode(passcode: string): void {
  if (typeof passcode !== "string" || passcode.length < MIN_PASSCODE_LENGTH) {
    throw new TradeWalletPasscodeError(PASSCODE_MIN_ERROR);
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseSingleEnvelopeObject(parsed: unknown): EncryptedWalletEnvelope | null {
  if (!isPlainObject(parsed)) return null;
  if (parsed.version !== 2) return null;
  if (typeof parsed.publicKey !== "string" || parsed.publicKey.length < 32 || parsed.publicKey.length > 44) return null;
  try {
    if (decodeBase58(parsed.publicKey).length !== 32) return null;
  } catch {
    return null;
  }
  if (
    typeof parsed.iterations !== "number" ||
    !Number.isSafeInteger(parsed.iterations) ||
    parsed.iterations < 100_000 ||
    parsed.iterations > 2_000_000
  ) {
    return null;
  }
  if (
    typeof parsed.saltB64 !== "string" ||
    typeof parsed.ivB64 !== "string" ||
    typeof parsed.ciphertextB64 !== "string"
  ) {
    return null;
  }

  const salt = base64ToBytes(parsed.saltB64);
  const iv = base64ToBytes(parsed.ivB64);
  const ciphertext = base64ToBytes(parsed.ciphertextB64);
  if (!salt || salt.length !== SALT_BYTES) return null;
  if (!iv || iv.length !== IV_BYTES) return null;
  if (!ciphertext || ciphertext.length < SECRET_KEY_BYTES + GCM_TAG_BYTES) return null;

  return {
    version: 2,
    publicKey: parsed.publicKey,
    saltB64: parsed.saltB64,
    ivB64: parsed.ivB64,
    ciphertextB64: parsed.ciphertextB64,
    iterations: parsed.iterations,
  };
}

/** Validates and parses a serialized v3 multi-wallet vault (or upgrades a v2 single-wallet envelope). */
export function parseEncryptedVault(raw: string | null | undefined): EncryptedWalletVault | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{")) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }

  if (!isPlainObject(parsed)) return null;

  if (parsed.version === 2) {
    const single = parseSingleEnvelopeObject(parsed);
    if (!single) return null;
    return {
      version: 3,
      activePublicKey: single.publicKey,
      wallets: [single],
    };
  }

  if (parsed.version !== 3) return null;
  if (typeof parsed.activePublicKey !== "string" || !Array.isArray(parsed.wallets) || parsed.wallets.length === 0) {
    return null;
  }

  const seen = new Set<string>();
  const wallets: EncryptedWalletEnvelope[] = [];
  for (const item of parsed.wallets) {
    const entry = parseSingleEnvelopeObject(item);
    if (!entry) return null;
    if (seen.has(entry.publicKey)) continue;
    seen.add(entry.publicKey);
    wallets.push(entry);
  }

  if (wallets.length === 0 || !seen.has(parsed.activePublicKey)) return null;

  return {
    version: 3,
    activePublicKey: parsed.activePublicKey,
    wallets,
  };
}

/**
 * Validates and parses a serialized v2 AES-256-GCM encrypted wallet envelope.
 * When given a v3 multi-wallet vault JSON string, returns its active wallet's v2 envelope.
 */
export function parseEncryptedEnvelope(raw: string | null | undefined): EncryptedWalletEnvelope | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{")) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }

  if (!isPlainObject(parsed)) return null;
  if (parsed.version === 2) {
    return parseSingleEnvelopeObject(parsed);
  }
  if (parsed.version === 3) {
    const vault = parseEncryptedVault(trimmed);
    if (!vault) return null;
    return vault.wallets.find((entry) => entry.publicKey === vault.activePublicKey) ?? null;
  }
  return null;
}

function readStoredVaultRaw(): { raw: string; vault: EncryptedWalletVault; rawVersion: 2 | 3 } | null {
  const storage = getStorageOrNull();
  if (!storage) return null;
  let raw: string | null = null;
  try {
    raw = storage.getItem(INSTANT_STORAGE_KEY);
  } catch {
    return null;
  }
  if (!raw) return null;
  const vault = parseEncryptedVault(raw);
  if (!vault) return null;
  let rawVersion: 2 | 3 = 3;
  try {
    const parsed = JSON.parse(raw.trim()) as { version?: unknown };
    if (parsed.version === 2) rawVersion = 2;
  } catch {
    // Default to 3.
  }
  return { raw, vault, rawVersion };
}

function readLegacyPlaintextEntry(): { key: string; secret: Uint8Array; address: string } | null {
  const storage = getStorageOrNull();
  if (!storage) return null;

  const candidateKeys = [LEGACY_INSTANT_STORAGE_KEY, INSTANT_STORAGE_KEY];
  for (const key of candidateKeys) {
    let raw: string | null = null;
    try {
      raw = storage.getItem(key);
    } catch {
      continue;
    }
    if (!raw) continue;
    const trimmed = raw.trim();
    // Skip valid v2/v3 encrypted JSON vaults.
    if (trimmed.startsWith("{") && parseEncryptedVault(trimmed)) continue;
    const secret = parseSecretKeyInput(trimmed);
    if (secret && secret.length === SECRET_KEY_BYTES) {
      return { key, secret, address: publicKeyFromSecret(secret) };
    }
  }

  return null;
}

function writeVaultPayloadStrict(vault: EncryptedWalletVault): string {
  const storage = requireStorage();
  if (vault.wallets.length === 0 || !vault.wallets.some((entry) => entry.publicKey === vault.activePublicKey)) {
    throw new TradeWalletStorageError("Cannot persist an invalid encrypted wallet vault.");
  }

  const payload = JSON.stringify(vault);

  try {
    storage.setItem(INSTANT_STORAGE_KEY, payload);
  } catch (err) {
    const msg =
      "Failed to save encrypted trade wallet to localStorage (storage full, private mode, or disabled). Do not deposit funds until storage works or your key is backed up.";
    lastStorageError = msg;
    notifyListeners();
    throw new TradeWalletStorageError(msg, err);
  }

  let readBack: string | null = null;
  try {
    readBack = storage.getItem(INSTANT_STORAGE_KEY);
  } catch (err) {
    const msg =
      "Failed to verify saved trade wallet in localStorage. Do not deposit funds until browser storage works or your key is backed up.";
    lastStorageError = msg;
    notifyListeners();
    throw new TradeWalletStorageError(msg, err);
  }

  if (readBack !== payload) {
    const msg =
      "Browser storage read-back verification failed: your encrypted wallet did not persist. Do not deposit funds until storage works or your key is backed up.";
    lastStorageError = msg;
    notifyListeners();
    throw new TradeWalletStorageError(msg);
  }

  const parsedReadBack = parseEncryptedVault(readBack);
  if (
    !parsedReadBack ||
    parsedReadBack.activePublicKey !== vault.activePublicKey ||
    !vault.wallets.every((expected) =>
      parsedReadBack.wallets.some((stored) => stored.publicKey === expected.publicKey),
    )
  ) {
    const msg =
      "Browser storage read-back verification failed: saved vault contents did not match. Do not deposit funds until storage works or your key is backed up.";
    lastStorageError = msg;
    notifyListeners();
    throw new TradeWalletStorageError(msg);
  }

  lastStorageError = null;
  return payload;
}

/**
 * Deletes legacy unencrypted `blood.instantWallet.v1` ONLY when the exact same address from v1
 * is encrypted, written to the vault, and verified via exact read-back.
 * NEVER deletes a legacy v1 key whose address is not safely persisted in the encrypted vault.
 */
function maybeRemoveLegacyV1IfVerified(
  storage: Storage,
  verifiedRawPayload: string,
  options?: { strictDelete?: boolean },
): void {
  let legacyRaw: string | null = null;
  try {
    legacyRaw = storage.getItem(LEGACY_INSTANT_STORAGE_KEY);
  } catch {
    return;
  }
  if (!legacyRaw) return;

  const legacySecret = parseSecretKeyInput(legacyRaw.trim());
  if (!legacySecret || legacySecret.length !== SECRET_KEY_BYTES) return;
  const legacyAddress = publicKeyFromSecret(legacySecret);
  legacySecret.fill(0);

  let readBack: string | null = null;
  try {
    readBack = storage.getItem(INSTANT_STORAGE_KEY);
  } catch {
    return;
  }
  if (readBack !== verifiedRawPayload) return;

  const verifiedVault = parseEncryptedVault(readBack);
  if (!verifiedVault) return;

  const hasExactMatch = verifiedVault.wallets.some((entry) => entry.publicKey === legacyAddress);
  if (!hasExactMatch) {
    // Legacy v1 holds a different wallet address that has NOT been encrypted into the vault yet.
    return;
  }

  try {
    storage.removeItem(LEGACY_INSTANT_STORAGE_KEY);
    if (options?.strictDelete && storage.getItem(LEGACY_INSTANT_STORAGE_KEY) !== null) {
      throw new Error("Legacy key remained after removeItem.");
    }
  } catch (err) {
    if (options?.strictDelete) {
      const msg =
        "Encrypted vault was saved, but clearing the legacy plaintext key failed. Clear browser site data after copying your encrypted backup.";
      lastStorageError = msg;
      notifyListeners();
      throw new TradeWalletStorageError(msg, err);
    }
  }
}

/**
 * Merges one or more encrypted wallets into the multi-wallet v3 vault without EVER overwriting
 * another existing wallet address, verifies persistence via read-back, and cleans up legacy v1
 * ONLY if the exact legacy v1 address is verified in the persisted vault.
 */
function upsertWalletsIntoVaultStrict(
  envelopesToAdd: readonly EncryptedWalletEnvelope[],
  nextActivePublicKey: string,
  options?: { strictLegacyDelete?: boolean },
): { vault: EncryptedWalletVault; payload: string } {
  const storage = requireStorage();
  let existingRaw: string | null = null;
  try {
    existingRaw = storage.getItem(INSTANT_STORAGE_KEY);
  } catch (err) {
    const msg =
      "Failed to inspect existing encrypted trade wallet storage. Do not deposit funds until browser storage works.";
    lastStorageError = msg;
    notifyListeners();
    throw new TradeWalletStorageError(msg, err);
  }

  let baseWallets: EncryptedWalletEnvelope[] = [];
  if (existingRaw && existingRaw.trim().length > 0) {
    const existingVault = parseEncryptedVault(existingRaw);
    if (existingVault) {
      baseWallets = [...existingVault.wallets];
    } else {
      const legacyInV2Slot = parseSecretKeyInput(existingRaw.trim());
      if (legacyInV2Slot && legacyInV2Slot.length === SECRET_KEY_BYTES) {
        const legacySlotAddr = publicKeyFromSecret(legacyInV2Slot);
        legacyInV2Slot.fill(0);
        const migratingSameKey = envelopesToAdd.some((entry) => entry.publicKey === legacySlotAddr);
        if (!migratingSameKey) {
          throw new Error(
            "An unencrypted legacy wallet is stored in this slot. Encrypt and migrate it first before adding another wallet.",
          );
        }
      }
    }
  }

  const nextWallets = [...baseWallets];
  for (const envelope of envelopesToAdd) {
    const idx = nextWallets.findIndex((existing) => existing.publicKey === envelope.publicKey);
    if (idx >= 0) {
      nextWallets[idx] = envelope;
    } else {
      nextWallets.push(envelope);
    }
  }

  const nextVault: EncryptedWalletVault = {
    version: 3,
    activePublicKey: nextActivePublicKey,
    wallets: nextWallets,
  };

  const payload = writeVaultPayloadStrict(nextVault);
  maybeRemoveLegacyV1IfVerified(storage, payload, { strictDelete: options?.strictLegacyDelete });
  return { vault: nextVault, payload };
}

function walletsEqual(a: readonly TradeWalletSummary[], b: readonly TradeWalletSummary[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (
      a[i].publicKey !== b[i].publicKey ||
      a[i].isActive !== b[i].isActive ||
      a[i].isUnlocked !== b[i].isUnlocked
    ) {
      return false;
    }
  }
  return true;
}

function computeSnapshot(): TradeWalletStateSnapshot {
  const origin = getCurrentOrigin();
  const stored = readStoredVaultRaw();
  const legacy = readLegacyPlaintextEntry();
  const legacyPublicKey = legacy ? legacy.address : null;
  if (legacy) legacy.secret.fill(0);

  if (stored) {
    const activePubkey = stored.vault.activePublicKey;
    const isUnlocked =
      unlockedRecord !== null &&
      unlockedRecord.address === activePubkey &&
      !unlockedRecord.secret.every((b) => b === 0);

    // Never allow a stale in-memory record whose address does not match the active vault wallet.
    if (unlockedRecord && !isUnlocked) {
      clearUnlockedInMemory();
    }

    const wallets: TradeWalletSummary[] = stored.vault.wallets.map((entry) => ({
      publicKey: entry.publicKey,
      isActive: entry.publicKey === activePubkey,
      isUnlocked: isUnlocked && entry.publicKey === activePubkey,
    }));

    return {
      status: isUnlocked ? "unlocked" : "locked",
      publicKey: activePubkey,
      origin,
      storageError: lastStorageError,
      envelopeVersion: stored.rawVersion,
      wallets,
      legacyPublicKey,
    };
  }

  if (unlockedRecord) {
    clearUnlockedInMemory();
  }

  if (legacyPublicKey) {
    return {
      status: "legacy_unencrypted",
      publicKey: legacyPublicKey,
      origin,
      storageError: lastStorageError,
      envelopeVersion: 1,
      wallets: EMPTY_WALLETS,
      legacyPublicKey,
    };
  }

  return {
    status: "empty",
    publicKey: null,
    origin,
    storageError: lastStorageError,
    envelopeVersion: null,
    wallets: EMPTY_WALLETS,
    legacyPublicKey: null,
  };
}

function refreshSnapshot(): TradeWalletStateSnapshot {
  const next = computeSnapshot();
  if (
    cachedSnapshot.status === next.status &&
    cachedSnapshot.publicKey === next.publicKey &&
    cachedSnapshot.origin === next.origin &&
    cachedSnapshot.storageError === next.storageError &&
    cachedSnapshot.envelopeVersion === next.envelopeVersion &&
    cachedSnapshot.legacyPublicKey === next.legacyPublicKey &&
    walletsEqual(cachedSnapshot.wallets, next.wallets)
  ) {
    return cachedSnapshot;
  }
  cachedSnapshot = next;
  return cachedSnapshot;
}

async function deriveAesGcmKey(
  passcode: string,
  salt: Uint8Array,
  iterations: number,
  usages: KeyUsage[],
): Promise<CryptoKey> {
  const cryptoObj = getWebCrypto();
  const passphraseBytes = new TextEncoder().encode(passcode);
  const keyMaterial = await cryptoObj.subtle.importKey(
    "raw",
    toArrayBuffer(passphraseBytes),
    "PBKDF2",
    false,
    ["deriveKey"],
  );
  return cryptoObj.subtle.deriveKey(
    {
      name: "PBKDF2",
      hash: "SHA-256",
      salt: toArrayBuffer(salt),
      iterations,
    },
    keyMaterial,
    {
      name: "AES-GCM",
      length: 256,
    },
    false,
    usages,
  );
}

async function validateSolanaKeypairBytes(bytes: Uint8Array): Promise<{ address: string; secret: Uint8Array }> {
  const { Keypair } = await import("@solana/web3.js");
  let kp: InstanceType<typeof Keypair>;
  try {
    kp = Keypair.fromSecretKey(bytes, { skipValidation: false });
    const derived = Keypair.fromSeed(bytes.subarray(0, PUBLIC_KEY_OFFSET));
    if (!derived.publicKey.equals(kp.publicKey)) {
      throw new Error("Derived public key mismatch.");
    }
  } catch {
    throw new Error("Invalid Solana private key: secret seed and public key do not match.");
  }
  return {
    address: kp.publicKey.toBase58(),
    secret: new Uint8Array(kp.secretKey),
  };
}

/** Encodes a 64-byte Solana secret key into canonical Base58. */
export function encodeSecretKey(secret: Uint8Array): string {
  if (secret.length !== SECRET_KEY_BYTES) {
    throw new Error("Solana secret key must be exactly 64 bytes.");
  }
  return base58(secret);
}

/** Extracts the Base58 public key from the trailing 32 bytes of a 64-byte Solana secret key. */
export function publicKeyFromSecret(secret: Uint8Array): string {
  if (secret.length !== SECRET_KEY_BYTES) {
    throw new Error("Solana secret key must be exactly 64 bytes.");
  }
  return base58(secret.subarray(PUBLIC_KEY_OFFSET, SECRET_KEY_BYTES));
}

/**
 * Parses a user-supplied Solana private key in either JSON byte-array format (`[1, 2, ...]`)
 * or Base58 format. Returns `null` for any invalid input and never throws.
 */
export function parseSecretKeyInput(input: string): Uint8Array | null {
  if (typeof input !== "string") return null;
  const trimmed = input.trim();
  if (trimmed.length === 0) return null;

  if (trimmed.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (!Array.isArray(parsed) || parsed.length !== SECRET_KEY_BYTES) return null;
      const bytes = new Uint8Array(SECRET_KEY_BYTES);
      for (let i = 0; i < SECRET_KEY_BYTES; i++) {
        const value: unknown = parsed[i];
        if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 255) {
          return null;
        }
        bytes[i] = value;
      }
      return bytes;
    } catch {
      return null;
    }
  }

  try {
    const decoded = decodeBase58(trimmed);
    return decoded.length === SECRET_KEY_BYTES ? decoded : null;
  } catch {
    return null;
  }
}

/**
 * Encrypts a 64-byte Solana secret key using WebCrypto AES-256-GCM with a key derived via
 * PBKDF2-SHA256 (210,000 iterations, random 16-byte salt, random 12-byte IV).
 */
export async function encryptSecretKey(secret: Uint8Array, passcode: string): Promise<EncryptedWalletEnvelope> {
  if (secret.length !== SECRET_KEY_BYTES) {
    throw new Error("Solana secret key must be exactly 64 bytes.");
  }
  validatePasscode(passcode);

  const cryptoObj = getWebCrypto();
  const salt = cryptoObj.getRandomValues(new Uint8Array(SALT_BYTES));
  const iv = cryptoObj.getRandomValues(new Uint8Array(IV_BYTES));
  const aesKey = await deriveAesGcmKey(passcode, salt, PBKDF2_ITERATIONS, ["encrypt"]);
  const encryptedBuf = await cryptoObj.subtle.encrypt(
    { name: "AES-GCM", iv: toArrayBuffer(iv) },
    aesKey,
    toArrayBuffer(secret),
  );

  return {
    version: 2,
    publicKey: publicKeyFromSecret(secret),
    saltB64: bytesToBase64(salt),
    ivB64: bytesToBase64(iv),
    ciphertextB64: bytesToBase64(new Uint8Array(encryptedBuf)),
    iterations: PBKDF2_ITERATIONS,
  };
}

/** Decrypts a v2 AES-256-GCM wallet envelope using the supplied passcode. Throws `TradeWalletPasscodeError` on mismatch. */
export async function decryptSecretKey(envelope: EncryptedWalletEnvelope, passcode: string): Promise<Uint8Array> {
  if (typeof passcode !== "string" || passcode.length === 0) {
    throw new TradeWalletPasscodeError(WRONG_PASSCODE_ERROR);
  }
  const validated = parseSingleEnvelopeObject(envelope);
  if (!validated) {
    throw new TradeWalletPasscodeError(WRONG_PASSCODE_ERROR);
  }

  const salt = base64ToBytes(validated.saltB64);
  const iv = base64ToBytes(validated.ivB64);
  const ciphertext = base64ToBytes(validated.ciphertextB64);
  if (!salt || !iv || !ciphertext) {
    throw new TradeWalletPasscodeError(WRONG_PASSCODE_ERROR);
  }

  const cryptoObj = getWebCrypto();
  const aesKey = await deriveAesGcmKey(passcode, salt, validated.iterations, ["decrypt"]);

  let plainBuf: ArrayBuffer;
  try {
    plainBuf = await cryptoObj.subtle.decrypt(
      { name: "AES-GCM", iv: toArrayBuffer(iv) },
      aesKey,
      toArrayBuffer(ciphertext),
    );
  } catch {
    throw new TradeWalletPasscodeError(WRONG_PASSCODE_ERROR);
  }

  const secret = new Uint8Array(plainBuf);
  if (secret.length !== SECRET_KEY_BYTES || publicKeyFromSecret(secret) !== validated.publicKey) {
    secret.fill(0);
    throw new TradeWalletPasscodeError(WRONG_PASSCODE_ERROR);
  }

  return secret;
}

/** Returns the current trade wallet status without reading or exposing decrypted secret bytes. */
export function getTradeWalletStatus(): TradeWalletStatus {
  return refreshSnapshot().status;
}

/** Returns a stable snapshot of the encrypted trade wallet state for React `useSyncExternalStore`. */
export function getTradeWalletState(): TradeWalletStateSnapshot {
  return refreshSnapshot();
}

/** Subscribes to trade wallet lock/unlock/switch/migration/storage-error state changes. */
export function subscribeTradeWallet(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Recomputes state from browser storage (useful after cross-tab `storage` events). */
export function refreshTradeWalletState(): TradeWalletStateSnapshot {
  const prev = cachedSnapshot;
  const next = refreshSnapshot();
  if (next !== prev) {
    for (const listener of listeners) listener();
  }
  return next;
}

/** Clears the last recorded storage failure banner message. */
export function clearTradeWalletStorageError(): void {
  if (lastStorageError === null) return;
  lastStorageError = null;
  notifyListeners();
}

/** Probes browser `localStorage` write + read-back persistence without touching wallet keys. */
export function checkTradeWalletStorage(): { ok: true } | { ok: false; error: string } {
  const probe = `probe-${Date.now()}`;
  try {
    const storage = requireStorage();
    storage.setItem(STORAGE_PROBE_KEY, probe);
    const readBack = storage.getItem(STORAGE_PROBE_KEY);
    storage.removeItem(STORAGE_PROBE_KEY);
    if (readBack !== probe) {
      const msg =
        "Browser storage read-back probe failed. Do not deposit funds until browser storage persists reliably.";
      lastStorageError = msg;
      notifyListeners();
      return { ok: false, error: msg };
    }
    if (lastStorageError !== null) {
      lastStorageError = null;
      notifyListeners();
    }
    return { ok: true };
  } catch (err) {
    const msg =
      err instanceof TradeWalletStorageError
        ? err.message
        : "Browser localStorage write failed. Do not deposit funds until storage is enabled or your key is backed up.";
    lastStorageError = msg;
    notifyListeners();
    return { ok: false, error: msg };
  }
}

/** Returns true when a legacy v1 unencrypted plaintext key is detected in browser storage. */
export function hasLegacyPlaintextWallet(): boolean {
  const legacy = readLegacyPlaintextEntry();
  if (!legacy) return false;
  legacy.secret.fill(0);
  return true;
}

/** Returns the active wallet's encrypted envelope (public key + ciphertext metadata only), or null. */
export function getStoredEncryptedEnvelope(): EncryptedWalletEnvelope | null {
  const stored = readStoredVaultRaw();
  if (!stored) return null;
  return stored.vault.wallets.find((entry) => entry.publicKey === stored.vault.activePublicKey) ?? null;
}

/** Returns all encrypted wallet envelopes stored in the multi-wallet vault (public metadata + ciphertext only). */
export function listEncryptedTradeWallets(): EncryptedWalletEnvelope[] {
  return readStoredVaultRaw()?.vault.wallets ?? [];
}

/**
 * Exports the encrypted vault JSON string for safe backup or cross-origin transfer.
 * Pass `publicKey` to export a single wallet's v2 envelope, or omit to export the full stored vault.
 */
export function exportEncryptedBackup(publicKey?: string): string | null {
  const stored = readStoredVaultRaw();
  if (!stored) return null;
  if (publicKey) {
    const found = stored.vault.wallets.find((entry) => entry.publicKey === publicKey);
    return found ? JSON.stringify(found) : null;
  }
  return stored.raw;
}

/**
 * Generates a fresh Solana keypair, encrypts it with AES-256-GCM, appends it to the multi-wallet vault
 * without overwriting any existing wallets, verifies storage persistence, and unlocks it in memory.
 */
export async function createEncryptedTradeWallet(passcode: string): Promise<InstantWalletRecord> {
  validatePasscode(passcode);
  const { Keypair } = await import("@solana/web3.js");
  const kp = Keypair.generate();
  const secret = new Uint8Array(kp.secretKey);
  const address = kp.publicKey.toBase58();

  try {
    const envelope = await encryptSecretKey(secret, passcode);
    upsertWalletsIntoVaultStrict([envelope], address);

    const record = setUnlockedInMemory(address, secret);
    notifyListeners();
    return record;
  } finally {
    secret.fill(0);
  }
}

/**
 * Imports an encrypted v2 single-wallet or v3 multi-wallet JSON backup, validates the passcode,
 * merges wallets into the multi-wallet vault without overwriting existing wallets, verifies persistence,
 * and unlocks the active imported wallet in memory.
 */
export async function importEncryptedBackup(backupJson: string, passcode: string): Promise<InstantWalletRecord> {
  validatePasscode(passcode);
  const backupVault = parseEncryptedVault(backupJson);
  if (!backupVault) {
    throw new Error("Invalid encrypted wallet backup JSON.");
  }

  const targetEnvelope = backupVault.wallets.find((entry) => entry.publicKey === backupVault.activePublicKey);
  if (!targetEnvelope) {
    throw new Error("Invalid encrypted wallet backup JSON.");
  }

  const secret = await decryptSecretKey(targetEnvelope, passcode);
  try {
    const validated = await validateSolanaKeypairBytes(secret);
    if (validated.address !== targetEnvelope.publicKey) {
      validated.secret.fill(0);
      throw new TradeWalletPasscodeError(WRONG_PASSCODE_ERROR);
    }
    try {
      upsertWalletsIntoVaultStrict(backupVault.wallets, validated.address);
      const record = setUnlockedInMemory(validated.address, validated.secret);
      notifyListeners();
      return record;
    } finally {
      validated.secret.fill(0);
    }
  } finally {
    secret.fill(0);
  }
}

/**
 * Validates and imports a Solana private key (Base58 or 64-byte JSON array) or an encrypted v2/v3 backup JSON,
 * stores ONLY the AES-256-GCM encrypted envelope in the multi-wallet vault with read-back verification
 * (preserving all existing wallets), and unlocks it in memory.
 */
export async function importEncryptedTradeWallet(secretInput: string, passcode: string): Promise<InstantWalletRecord> {
  validatePasscode(passcode);
  if (typeof secretInput !== "string" || secretInput.trim().length === 0) {
    throw new Error(INVALID_SECRET_INPUT_ERROR);
  }

  const trimmed = secretInput.trim();
  if (trimmed.startsWith("{")) {
    return importEncryptedBackup(trimmed, passcode);
  }

  const bytes = parseSecretKeyInput(trimmed);
  if (!bytes) throw new Error(INVALID_SECRET_INPUT_ERROR);

  const validated = await validateSolanaKeypairBytes(bytes);
  bytes.fill(0);

  try {
    const envelope = await encryptSecretKey(validated.secret, passcode);
    upsertWalletsIntoVaultStrict([envelope], validated.address);

    const record = setUnlockedInMemory(validated.address, validated.secret);
    notifyListeners();
    return record;
  } finally {
    validated.secret.fill(0);
  }
}

/**
 * Decrypts the active (or specified `targetPublicKey`) encrypted wallet with `passcode`,
 * switches `activePublicKey` to it if different, and holds the secret key strictly in in-memory module state.
 */
export async function unlockTradeWallet(passcode: string, targetPublicKey?: string): Promise<InstantWalletRecord> {
  const stored = readStoredVaultRaw();
  if (!stored) {
    if (hasLegacyPlaintextWallet()) {
      throw new Error("Legacy unencrypted wallet detected. Set a passcode to encrypt and migrate it first.");
    }
    throw new Error("No encrypted trade wallet found in this browser.");
  }

  const resolvedPublicKey = targetPublicKey ?? stored.vault.activePublicKey;
  const targetEnvelope = stored.vault.wallets.find((entry) => entry.publicKey === resolvedPublicKey);
  if (!targetEnvelope) {
    throw new Error("Selected wallet was not found in this browser's encrypted vault.");
  }

  const secret = await decryptSecretKey(targetEnvelope, passcode);
  try {
    const validated = await validateSolanaKeypairBytes(secret);
    if (validated.address !== targetEnvelope.publicKey) {
      validated.secret.fill(0);
      throw new TradeWalletPasscodeError(WRONG_PASSCODE_ERROR);
    }
    try {
      if (stored.vault.activePublicKey !== validated.address) {
        writeVaultPayloadStrict({
          version: 3,
          activePublicKey: validated.address,
          wallets: stored.vault.wallets,
        });
      }
      const record = setUnlockedInMemory(validated.address, validated.secret);
      lastStorageError = null;
      notifyListeners();
      return record;
    } finally {
      validated.secret.fill(0);
    }
  } finally {
    secret.fill(0);
  }
}

/** Switches to another encrypted wallet in the vault and unlocks it with its passcode. */
export async function switchTradeWallet(publicKey: string, passcode: string): Promise<InstantWalletRecord> {
  return unlockTradeWallet(passcode, publicKey);
}

/** Changes the selected active wallet in the vault without unlocking it; locks memory if switching away from the unlocked wallet. */
export function selectActiveTradeWallet(publicKey: string): void {
  const stored = readStoredVaultRaw();
  if (!stored) throw new Error("No encrypted trade wallet found in this browser.");
  if (!stored.vault.wallets.some((entry) => entry.publicKey === publicKey)) {
    throw new Error("Selected wallet was not found in this browser's encrypted vault.");
  }
  if (stored.vault.activePublicKey === publicKey) return;

  writeVaultPayloadStrict({
    version: 3,
    activePublicKey: publicKey,
    wallets: stored.vault.wallets,
  });

  if (unlockedRecord && unlockedRecord.address !== publicKey) {
    clearUnlockedInMemory();
  }
  notifyListeners();
}

/** Removes a single encrypted wallet from the multi-wallet vault without touching any other saved wallets. */
export function removeEncryptedTradeWallet(publicKey: string): void {
  const stored = readStoredVaultRaw();
  if (!stored) {
    clearUnlockedInMemory();
    notifyListeners();
    return;
  }

  const remaining = stored.vault.wallets.filter((entry) => entry.publicKey !== publicKey);
  if (unlockedRecord && unlockedRecord.address === publicKey) {
    clearUnlockedInMemory();
  }

  if (remaining.length === 0) {
    const storage = getStorageOrNull();
    if (storage) {
      try {
        storage.removeItem(INSTANT_STORAGE_KEY);
      } catch {
        // Storage may be restricted.
      }
    }
    clearUnlockedInMemory();
    notifyListeners();
    return;
  }

  const nextActive =
    stored.vault.activePublicKey === publicKey || !remaining.some((entry) => entry.publicKey === stored.vault.activePublicKey)
      ? remaining[0].publicKey
      : stored.vault.activePublicKey;

  writeVaultPayloadStrict({
    version: 3,
    activePublicKey: nextActive,
    wallets: remaining,
  });

  if (unlockedRecord && unlockedRecord.address !== nextActive) {
    clearUnlockedInMemory();
  }
  notifyListeners();
}

/** Locks the trade wallet by zeroing all in-memory secret bytes immediately. */
export function lockTradeWallet(): void {
  clearUnlockedInMemory();
  notifyListeners();
}

/**
 * Encrypts a detected legacy v1 plaintext key with AES-256-GCM (PBKDF2-SHA256, 210,000 iterations),
 * preserves any existing encrypted wallets, verifies exact read-back persistence in `localStorage`,
 * then permanently removes the legacy plaintext entry for that exact verified address.
 */
export async function migrateLegacyPlaintextWallet(passcode: string): Promise<InstantWalletRecord> {
  validatePasscode(passcode);
  const legacy = readLegacyPlaintextEntry();
  if (!legacy) {
    throw new Error("No legacy unencrypted wallet found to migrate.");
  }

  try {
    const validated = await validateSolanaKeypairBytes(legacy.secret);
    try {
      const envelope = await encryptSecretKey(validated.secret, passcode);
      upsertWalletsIntoVaultStrict([envelope], validated.address, {
        strictLegacyDelete: legacy.key === LEGACY_INSTANT_STORAGE_KEY,
      });

      const record = setUnlockedInMemory(validated.address, validated.secret);
      notifyListeners();
      return record;
    } finally {
      validated.secret.fill(0);
    }
  } finally {
    legacy.secret.fill(0);
  }
}

/**
 * Creates a new encrypted Instant Trade Wallet. Requires a passcode of at least 6 characters at compile time and runtime.
 */
export async function createInstantWallet(passcode: string): Promise<InstantWalletRecord> {
  if (typeof passcode !== "string" || passcode.length < MIN_PASSCODE_LENGTH) {
    throw new TradeWalletPasscodeError(
      `Set a passcode (at least ${MIN_PASSCODE_LENGTH} characters) to create an encrypted Instant Trade Wallet.`,
    );
  }
  return createEncryptedTradeWallet(passcode);
}

/**
 * Imports and encrypts an Instant Trade Wallet. Requires a passcode of at least 6 characters at compile time and runtime.
 */
export async function importInstantWallet(input: string, passcode: string): Promise<InstantWalletRecord> {
  if (typeof passcode !== "string" || passcode.length < MIN_PASSCODE_LENGTH) {
    throw new TradeWalletPasscodeError(
      `Set a passcode (at least ${MIN_PASSCODE_LENGTH} characters) to import and encrypt an Instant Trade Wallet.`,
    );
  }
  return importEncryptedTradeWallet(input, passcode);
}

/**
 * Returns the unlocked in-memory trade wallet record ONLY when it matches the active vault address,
 * or `null` when locked, mismatched, unmigrated, or absent.
 * Never loads or exposes unencrypted plaintext keys from `localStorage`.
 */
export function loadInstantWallet(): InstantWalletRecord | null {
  if (!unlockedRecord || unlockedRecord.secret.every((b) => b === 0)) return null;
  const stored = readStoredVaultRaw();
  if (!stored || stored.vault.activePublicKey !== unlockedRecord.address) {
    clearUnlockedInMemory();
    return null;
  }
  return unlockedRecord;
}

/** Exports the unlocked in-memory secret key as canonical Base58, or `null` when locked or absent. */
export function exportInstantSecretKey(): string | null {
  const record = loadInstantWallet();
  return record ? encodeSecretKey(record.secret) : null;
}

/** Permanently wipes in-memory secret bytes and removes all encrypted and legacy v1 storage entries. */
export function clearInstantWallet(): void {
  clearUnlockedInMemory();
  sessionBuffer = null;
  const storage = getStorageOrNull();
  if (storage) {
    try {
      storage.removeItem(INSTANT_STORAGE_KEY);
      storage.removeItem(LEGACY_INSTANT_STORAGE_KEY);
    } catch {
      // Storage may be unavailable in restricted browser contexts.
    }
  }
  lastStorageError = null;
  notifyListeners();
}

/** Signs a legacy `Transaction` or `VersionedTransaction` locally with an unlocked 64-byte Solana secret key. */
export async function signWithSecret<T>(transaction: T, secret: Uint8Array): Promise<T> {
  if (secret.length !== SECRET_KEY_BYTES) {
    throw new Error("Solana secret key must be exactly 64 bytes.");
  }
  if (secret.every((byte) => byte === 0)) {
    throw new Error("Trade wallet is locked. Unlock with your passcode to sign.");
  }

  const web3 = await import("@solana/web3.js");
  const keypair = web3.Keypair.fromSecretKey(secret, { skipValidation: false });

  if (transaction instanceof web3.VersionedTransaction) {
    transaction.sign([keypair]);
    return transaction;
  }

  if (transaction instanceof web3.Transaction) {
    transaction.partialSign(keypair);
    return transaction;
  }

  throw new Error("Unsupported transaction type for instant signing.");
}
