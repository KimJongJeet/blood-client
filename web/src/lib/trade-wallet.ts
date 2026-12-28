import { base58, decodeBase58 } from "./base58.ts";

export const INSTANT_WALLET_ID = "blood-instant";
export const INSTANT_STORAGE_KEY = "blood.instantWallet.v1";

export type InstantWalletRecord = {
  address: string;
  secret: Uint8Array;
};

const SECRET_KEY_BYTES = 64;
const PUBLIC_KEY_OFFSET = 32;
const INVALID_SECRET_INPUT_ERROR = "Enter a valid 64-byte Solana private key (Base58 or JSON array).";

function getStorage(): Storage | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage ?? null;
  } catch {
    return null;
  }
}

function saveStoredSecret(encoded: string): void {
  const storage = getStorage();
  if (!storage) return;
  try {
    storage.setItem(INSTANT_STORAGE_KEY, encoded);
  } catch {
    // Storage may be unavailable in restricted browser contexts.
  }
}

function readStoredSecret(): string | null {
  const storage = getStorage();
  if (!storage) return null;
  try {
    return storage.getItem(INSTANT_STORAGE_KEY);
  } catch {
    return null;
  }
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

/** Generates a fresh self-custodial instant trade keypair and stores it locally in the browser. */
export async function createInstantWallet(): Promise<InstantWalletRecord> {
  const { Keypair } = await import("@solana/web3.js");
  const kp = Keypair.generate();
  const secret = new Uint8Array(kp.secretKey);
  const address = kp.publicKey.toBase58();
  saveStoredSecret(encodeSecretKey(secret));
  return { address, secret };
}

/** Validates and imports an existing 64-byte Solana private key into local browser storage. */
export async function importInstantWallet(input: string): Promise<InstantWalletRecord> {
  const bytes = parseSecretKeyInput(input);
  if (!bytes) throw new Error(INVALID_SECRET_INPUT_ERROR);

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

  const secret = new Uint8Array(kp.secretKey);
  const address = kp.publicKey.toBase58();
  saveStoredSecret(encodeSecretKey(secret));
  return { address, secret };
}

/** Loads the stored instant trade wallet from browser storage, or returns `null` if unavailable or malformed. */
export function loadInstantWallet(): InstantWalletRecord | null {
  const raw = readStoredSecret();
  if (!raw) return null;
  try {
    const secret = decodeBase58(raw.trim());
    if (secret.length !== SECRET_KEY_BYTES) return null;
    return { address: publicKeyFromSecret(secret), secret };
  } catch {
    return null;
  }
}

/** Exports the stored instant trade wallet secret key as a Base58 string, or returns `null` if none is stored. */
export function exportInstantSecretKey(): string | null {
  const record = loadInstantWallet();
  return record ? encodeSecretKey(record.secret) : null;
}

/** Permanently removes the stored instant trade wallet key from browser storage. */
export function clearInstantWallet(): void {
  const storage = getStorage();
  if (!storage) return;
  try {
    storage.removeItem(INSTANT_STORAGE_KEY);
  } catch {
    // Storage may be unavailable in restricted browser contexts.
  }
}

/** Signs a legacy `Transaction` or `VersionedTransaction` locally with a 64-byte Solana secret key. */
export async function signWithSecret<T>(transaction: T, secret: Uint8Array): Promise<T> {
  if (secret.length !== SECRET_KEY_BYTES) {
    throw new Error("Solana secret key must be exactly 64 bytes.");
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
