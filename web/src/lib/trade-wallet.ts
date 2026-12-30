import { base58, decodeBase58 } from "./base58.ts";

export const INSTANT_WALLET_ID = "blood-instant";
export const INSTANT_STORAGE_KEY = "blood.instantWallet.v2";
export const LEGACY_INSTANT_STORAGE_KEY = "blood.instantWallet.v1";
/** Tells the other tabs which wallet somebody removes on purpose. It stands in the storage only while that happens. */
export const REMOVED_STORAGE_KEY = "blood.instantWallet.removed";
/** The addresses of the wallets whose backup or key somebody has copied here, or has brought here. */
export const BACKED_UP_STORAGE_KEY = "blood.instantWallet.backedUp";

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
const STORAGE_LOCK = "blood.instantWallet";
/** How long a tab waits for another one that is storing a wallet. */
const LOCK_WAIT_MS = 3_000;
/** After this long, what another tab wrote at the same moment has arrived here. */
const SETTLE_MS = 40;
const SETTLE_TRIES = 5;

const INVALID_SECRET_INPUT_ERROR = "This is not a Solana private key. Paste the whole key.";
const INVALID_BACKUP_ERROR = "This is not a wallet backup. Paste the whole text that you copied.";
const NEWER_BACKUP_ERROR = "This backup is from a newer version of this page. Reload the page and try again.";
const PASSCODE_MIN_ERROR = `Passcode must be at least ${MIN_PASSCODE_LENGTH} characters.`;
const WRONG_PASSCODE_ERROR = "Wrong passcode.";
const BLOCKED_STORAGE_ERROR =
  "This browser does not let the page save anything (a private window, or site data is blocked). Do not deposit funds here.";
const UNREAD_STORAGE_ERROR = "This page cannot read what this browser has saved. Do not deposit funds until it can.";
const UNSAVED_ERROR =
  "This browser did not save the change: its storage is full or blocked. Do not deposit funds until saving works.";
const LOST_WALLET_ERROR =
  "This browser no longer has this wallet saved. It is only open in this page: save it again before you close it.";
const UNREADABLE_ERROR =
  "The wallet stored in this browser cannot be read by this page and is still there. Copy the stored text and keep it.";
const NEWER_ERROR =
  "The wallet stored in this browser is from a newer version. It cannot be read by this page and is still there. Reload the page.";
const PLAIN_COPY_LEFT_ERROR =
  "The wallet is encrypted now, but its old unencrypted copy could not be deleted. Reload the page and encrypt it once more.";
const OTHER_PAYER_ERROR = "This was prepared for another wallet. Nothing was signed. Try again.";
const PLAIN_SLOT_ERROR = "This browser still has a wallet that is not encrypted. Encrypt that one first.";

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

export type TradeWalletStatus = "empty" | "legacy_unencrypted" | "unreadable" | "locked" | "unlocked";

export interface TradeWalletStateSnapshot {
  status: TradeWalletStatus;
  publicKey: string | null;
  origin: string | null;
  storageError: string | null;
  envelopeVersion: 1 | 2 | 3 | null;
  wallets: readonly TradeWalletSummary[];
  legacyPublicKey: string | null;
  /** How many wallets lie in this browser that this page cannot read. They stay as they are. */
  unreadable: number;
  /** Whether those are from a newer version of this page: then it helps to reload it. */
  newer: boolean;
  /** Whether the open wallet is no longer stored in this browser, so that this page holds the last copy of its key. */
  unsaved: boolean;
  /** Whether somebody has taken a backup of the wallet at `publicKey`, as far as this browser knows. */
  backedUp: boolean;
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
  unreadable: 0,
  newer: false,
  unsaved: false,
  backedUp: false,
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

/** Thrown instead of writing over a stored text that this page cannot read. */
export class TradeWalletUnreadableError extends Error {
  readonly code: "TRADE_WALLET_UNREADABLE";

  constructor(newer: boolean) {
    super(newer ? NEWER_ERROR : UNREADABLE_ERROR);
    this.name = "TradeWalletUnreadableError";
    this.code = "TRADE_WALLET_UNREADABLE";
  }
}

// Decrypted secret key material is kept ONLY in module memory while unlocked.
let unlockedRecord: InstantWalletRecord | null = null;
// Tracks the last handed-out buffer so lockTradeWallet() zeroes it in place even if a caller cached a reference.
let sessionBuffer: { address: string; buffer: Uint8Array } | null = null;
/** The encrypted entry of the open wallet, as it is stored. With it the wallet can be stored again without the passcode. */
let unlockedEntry: string | null = null;
let lastStorageError: string | null = null;

const listeners = new Set<() => void>();
let cachedSnapshot: TradeWalletStateSnapshot = SERVER_TRADE_WALLET_STATE;

function notifyListeners(): void {
  refreshSnapshot();
  watchLeaving();
  for (const listener of listeners) listener();
}

const askBeforeLeaving = (event: Event): void => event.preventDefault();

/** Lets the browser ask before the page closes, but only while the page holds the last copy of a key. */
function watchLeaving(): void {
  if (typeof window === "undefined" || typeof window.removeEventListener !== "function") return;
  if (cachedSnapshot.unsaved) window.addEventListener("beforeunload", askBeforeLeaving);
  else window.removeEventListener("beforeunload", askBeforeLeaving);
}

/** Notes what is wrong with the storage, so that the page shows it, and makes the error to throw. */
function storageFailed(message: string, cause?: unknown): TradeWalletStorageError {
  lastStorageError = message;
  notifyListeners();
  return new TradeWalletStorageError(message, cause);
}

function getWebCrypto(): Crypto {
  const cryptoObj = globalThis.crypto;
  if (!cryptoObj || !cryptoObj.subtle || typeof cryptoObj.getRandomValues !== "function") {
    throw new Error("This browser cannot encrypt a wallet. Open the page in another browser.");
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
  let storage: Storage | null = null;
  let cause: unknown;
  try {
    storage = typeof window === "undefined" ? null : (window.localStorage ?? null);
  } catch (err) {
    cause = err;
  }
  if (!storage) throw storageFailed(BLOCKED_STORAGE_ERROR, cause);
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
  unlockedEntry = null;
}

/** Opens a wallet for this page. `entry` is the text of the encrypted entry that it is stored under. */
function setUnlockedInMemory(address: string, secretBytes: Uint8Array, entry: string): InstantWalletRecord {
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
  unlockedEntry = entry;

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

// ---------------------------------------------------------------------------
// What is stored. People keep money behind it, so three things hold on every path:
//
// 1. A text that this page cannot read is never written over and never removed. If it can read a vault only in part, the
//    text of the other entries goes into every later save as it is, letter by letter.
// 2. An entry gives way only to one that was opened with the passcode a moment ago and holds the key of its address.
// 3. Every save starts from what is stored at that moment, because another tab may have stored something since.
// ---------------------------------------------------------------------------

/** One entry of a vault, with the text it has in there. `wallet` is null if this page cannot read it. */
interface VaultEntry {
  readonly text: string;
  readonly wallet: EncryptedWalletEnvelope | null;
}

interface Vault {
  readonly kind: "vault";
  /** 2 is a single wallet, stored without a list around it. */
  readonly version: 2 | 3;
  /** The address that the vault names as the chosen one. */
  readonly active: string;
  readonly entries: readonly VaultEntry[];
  /** Whatever else a vault holds, as it is written there. */
  readonly rest: readonly string[];
}

type Slot =
  | { readonly kind: "empty" }
  /** An unencrypted key of the first version. */
  | { readonly kind: "plain"; readonly address: string }
  | { readonly kind: "unreadable"; readonly newer: boolean }
  | Vault;

/** A wallet on its way into the vault. `proven` says that the passcode has just opened it. */
interface Added extends VaultEntry {
  readonly wallet: EncryptedWalletEnvelope;
  readonly proven: boolean;
}

const EMPTY_VAULT: Vault = { kind: "vault", version: 3, active: "", entries: [], rest: [] };

/** Cuts the text of a JSON object or array into the texts of its members. The text has to be valid JSON. */
function membersOf(json: string): string[] {
  const members: string[] = [];
  let [depth, start, quoted] = [0, 1, false];
  for (let i = 0; i < json.length; i++) {
    const letter = json[i];
    if (quoted) {
      if (letter === "\\") i++;
      else if (letter === '"') quoted = false;
      continue;
    }
    if (letter === '"') quoted = true;
    else if (letter === "{" || letter === "[") depth++;
    else if (letter === "}" || letter === "]") depth--;
    if (depth === 0 || (depth === 1 && letter === ",")) {
      members.push(json.slice(start, i).trim());
      start = i + 1;
    }
  }
  return members.filter((member) => member !== "");
}

/** The members of a JSON object by their names, each as it is written. Null if the text is no such object or has a name twice. */
function objectOf(text: string): Map<string, string> | null {
  if (!text.startsWith("{")) return null;
  try {
    JSON.parse(text);
  } catch {
    return null;
  }
  const found = new Map<string, string>();
  for (const member of membersOf(text)) {
    let end = 1;
    while (member[end] !== '"') end += member[end] === "\\" ? 2 : 1;
    const name = JSON.parse(member.slice(0, end + 1)) as string;
    if (found.has(name)) return null;
    found.set(name, member.slice(member.indexOf(":", end + 1) + 1).trim());
  }
  return found;
}

function readSlot(raw: string | null | undefined): Slot {
  const text = typeof raw === "string" ? raw.trim() : "";
  if (text === "") return { kind: "empty" };

  const plain = parseSecretKeyInput(text);
  if (plain) {
    const address = publicKeyFromSecret(plain);
    plain.fill(0);
    return { kind: "plain", address };
  }

  const members = objectOf(text);
  const version: unknown = JSON.parse(members?.get("version") ?? "null");
  if (version === 2) {
    const wallet = parseSingleEnvelopeObject(JSON.parse(text));
    if (wallet) return { kind: "vault", version, active: wallet.publicKey, entries: [{ text, wallet }], rest: [] };
  }
  const list = members?.get("wallets");
  if (members && version === 3 && list?.startsWith("[")) {
    const active: unknown = JSON.parse(members.get("activePublicKey") ?? "null");
    return {
      kind: "vault",
      version,
      active: typeof active === "string" ? active : "",
      entries: membersOf(list).map((entry) => ({ text: entry, wallet: parseSingleEnvelopeObject(JSON.parse(entry)) })),
      rest: [...members]
        .filter(([name]) => name !== "version" && name !== "activePublicKey" && name !== "wallets")
        .map(([name, value]) => `${JSON.stringify(name)}:${value}`),
    };
  }
  return { kind: "unreadable", newer: typeof version === "number" && version > 3 };
}

const textOf = ({ active, entries, rest }: Vault): string =>
  `{${[
    '"version":3',
    `"activePublicKey":${JSON.stringify(active)}`,
    `"wallets":[${entries.map(({ text }) => text).join(",")}]`,
    ...rest,
  ].join(",")}}`;

/** The wallets of a vault that this page can read, each address once. */
function readableIn(vault: Vault): EncryptedWalletEnvelope[] {
  const found = new Map<string, EncryptedWalletEnvelope>();
  for (const { wallet } of vault.entries) {
    if (wallet && !found.has(wallet.publicKey)) found.set(wallet.publicKey, wallet);
  }
  return [...found.values()];
}

/** The chosen wallet of a vault: the one it names, or else the first one this page can read. */
function activeIn(vault: Vault): string | null {
  const wallets = readableIn(vault);
  return (wallets.find(({ publicKey }) => publicKey === vault.active) ?? wallets[0])?.publicKey ?? null;
}

/** Counts the entries that cannot be read. One whose wallet is there a second time, in a form that can be, is not missed. */
function unreadableIn(vault: Vault): number {
  const known = new Set(readableIn(vault).map(({ publicKey }) => publicKey));
  return vault.entries.filter(({ text, wallet }) => {
    if (wallet) return false;
    const entry: unknown = JSON.parse(text);
    return !(isPlainObject(entry) && typeof entry.publicKey === "string" && known.has(entry.publicKey));
  }).length;
}

/** Reads the readable part of a serialized v3 multi-wallet vault or v2 single-wallet envelope. Null if nothing in it can be read. */
export function parseEncryptedVault(raw: string | null | undefined): EncryptedWalletVault | null {
  const slot = readSlot(raw);
  const activePublicKey = slot.kind === "vault" ? activeIn(slot) : null;
  if (slot.kind !== "vault" || activePublicKey === null) return null;
  return { version: 3, activePublicKey, wallets: readableIn(slot) };
}

/**
 * Validates and parses a serialized v2 AES-256-GCM encrypted wallet envelope.
 * When given a v3 multi-wallet vault JSON string, returns its active wallet's v2 envelope.
 */
export function parseEncryptedEnvelope(raw: string | null | undefined): EncryptedWalletEnvelope | null {
  const vault = parseEncryptedVault(raw);
  return vault?.wallets.find(({ publicKey }) => publicKey === vault.activePublicKey) ?? null;
}

let lastRead: { raw: string | null; slot: Slot } | null = null;

/** What the browser has stored. Null if it does not say. */
function readStored(): Slot | null {
  if (typeof window === "undefined") return { kind: "empty" };
  const storage = getStorageOrNull();
  if (!storage) return null;
  let raw: string | null;
  try {
    raw = storage.getItem(INSTANT_STORAGE_KEY);
  } catch {
    return null;
  }
  if (lastRead?.raw !== raw) lastRead = { raw, slot: readSlot(raw) };
  return lastRead!.slot;
}

/** The unencrypted keys of the first version. They stood in a slot of their own, and an entry in ours is read as well. */
function readPlainKeys(): Uint8Array[] {
  const storage = getStorageOrNull();
  const keys: Uint8Array[] = [];
  for (const slot of [LEGACY_INSTANT_STORAGE_KEY, INSTANT_STORAGE_KEY]) {
    try {
      const secret = parseSecretKeyInput(storage?.getItem(slot) ?? "");
      if (secret) keys.push(secret);
    } catch {
      // A slot that cannot be read holds nothing to encrypt.
    }
  }
  return keys;
}

/** What stands in the slot of the first version, if it is no key that this page can read. Nothing here ever touches it. */
function readStrayText(): string | null {
  try {
    const text = getStorageOrNull()?.getItem(LEGACY_INSTANT_STORAGE_KEY);
    return text?.trim() && !parseSecretKeyInput(text) ? text : null;
  } catch {
    return null;
  }
}

/** What the browser did not let the page note. The page knows it for as long as it is open. */
let unwrittenBackedUp: string[] = [];

/** The addresses that are noted as backed up. A note that cannot be read only means that the page asks for a backup again. */
function readBackedUp(): string[] {
  try {
    const noted: unknown = JSON.parse(getStorageOrNull()?.getItem(BACKED_UP_STORAGE_KEY) ?? "[]");
    return Array.isArray(noted) ? [...noted.filter((one) => typeof one === "string"), ...unwrittenBackedUp] : unwrittenBackedUp;
  } catch {
    return unwrittenBackedUp;
  }
}

function writeBackedUp(addresses: string[]): void {
  const storage = getStorageOrNull();
  unwrittenBackedUp = addresses;
  try {
    if (!storage) return;
    if (addresses.length > 0) storage.setItem(BACKED_UP_STORAGE_KEY, JSON.stringify(addresses));
    else if (storage.getItem(BACKED_UP_STORAGE_KEY)) storage.removeItem(BACKED_UP_STORAGE_KEY);
    unwrittenBackedUp = [];
  } catch {
    // After a reload the page asks for a backup again.
  }
}

/** Notes that somebody has a copy of these wallets outside of this browser. */
export function noteBackedUp(addresses: readonly string[]): void {
  writeBackedUp([...new Set([...readBackedUp(), ...addresses])]);
  notifyListeners();
}

/** The address of the unencrypted key that is to be encrypted next, if there is one. */
function readPlainAddress(): string | null {
  const keys = readPlainKeys();
  const address = keys.length > 0 ? publicKeyFromSecret(keys[0]) : null;
  for (const key of keys) key.fill(0);
  return address;
}

/**
 * The vault in a slot, if more wallets may go into it. An unencrypted key gives way only to its own encrypted copy, a text
 * that cannot be read to nothing.
 */
function vaultToFill(slot: Slot, added: readonly Added[]): Vault {
  if (slot.kind === "empty") return EMPTY_VAULT;
  if (slot.kind === "unreadable") throw new TradeWalletUnreadableError(slot.newer);
  if (slot.kind === "plain") {
    if (added.some(({ wallet, proven }) => proven && wallet.publicKey === slot.address)) return EMPTY_VAULT;
    throw new Error(PLAIN_SLOT_ERROR);
  }
  if (slot.entries.length > 0 && readableIn(slot).length === 0) throw new TradeWalletUnreadableError(false);
  return slot;
}

/** Refuses early, before anybody makes a key for a vault that cannot take it. */
function refuseUnlessFillable(): void {
  const slot = readStored();
  if (slot) vaultToFill(slot, []);
}

/** The vault with more wallets in it. One that is there already stays, unless the new copy of it is proven. */
function withWallets(vault: Vault, added: readonly Added[], active: string): Vault {
  let entries = [...vault.entries];
  for (const { text, wallet, proven } of added) {
    const same = (entry: VaultEntry) => entry.wallet?.publicKey === wallet.publicKey;
    const at = entries.findIndex(same);
    if (at < 0) entries.push({ text, wallet });
    else if (proven) entries = entries.flatMap((entry, i) => (i === at ? { text, wallet } : same(entry) ? [] : entry));
  }
  return { ...vault, active, entries };
}

/**
 * The one place where the slot is written. Reads what is stored now, changes it and stores it again, all in one go. If the
 * browser stores half of it or nothing, what was there before is there again.
 */
function changeSlot(change: (slot: Slot) => Vault | null): void {
  const storage = requireStorage();
  let before: string | null;
  try {
    before = storage.getItem(INSTANT_STORAGE_KEY);
  } catch (err) {
    throw storageFailed(UNREAD_STORAGE_ERROR, err);
  }

  const slot = readSlot(before);
  const next = change(slot);
  if (next === null) return;
  const kept = slot.kind === "vault" ? slot.entries : [];
  if (kept.some((entry) => entry.wallet === null && !next.entries.includes(entry)) || slot.kind === "unreadable") {
    throw new TradeWalletUnreadableError(false);
  }

  const text = next.entries.length + next.rest.length > 0 ? textOf(next) : null;
  let after: string | null = null;
  let cause: unknown;
  try {
    if (text === null) storage.removeItem(INSTANT_STORAGE_KEY);
    else storage.setItem(INSTANT_STORAGE_KEY, text);
  } catch (err) {
    cause = err;
  }
  try {
    after = storage.getItem(INSTANT_STORAGE_KEY);
  } catch (err) {
    cause ??= err;
  }
  if (cause === undefined && after === text) {
    lastStorageError = null;
    return;
  }

  // What was there comes back, if half of ours stands in its place or a wallet is missing. If there was nothing, only our own
  // half goes: anything else was stored by another tab in the meantime.
  const left = readSlot(after);
  const whole = left.kind === "vault" && kept.every((entry) => left.entries.some((one) => one.text === entry.text));
  const half = after !== null && text !== null && text.startsWith(after);
  if (before === null ? half : after !== before && !whole) {
    try {
      if (before === null) storage.removeItem(INSTANT_STORAGE_KEY);
      else storage.setItem(INSTANT_STORAGE_KEY, before);
    } catch {
      // The error below says that the browser does not save.
    }
  }
  throw storageFailed(UNSAVED_ERROR, cause);
}

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Lets one tab at a time store wallets, in browsers that can arrange that. */
async function oneTabAtATime<T>(run: () => Promise<T>): Promise<T> {
  const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
  if (!locks) return run();
  let running = false;
  try {
    return await locks.request(STORAGE_LOCK, { signal: AbortSignal.timeout(LOCK_WAIT_MS) }, () => {
      running = true;
      return run();
    });
  } catch (err) {
    // Without the lock a save is still one step that starts from what is stored, and it is looked after once it is done.
    if (running) throw err;
    return run();
  }
}

/** Whether these wallets are stored: a proven one as it was given, any other in whatever form it was there before. */
function areStored(added: readonly Added[]): boolean {
  const slot = readStored();
  return (
    slot?.kind === "vault" &&
    added.every(({ text, wallet, proven }) =>
      slot.entries.some((entry) => (proven ? entry.text === text : entry.wallet?.publicKey === wallet.publicKey)),
    )
  );
}

/** Removes the unencrypted key of the first version, once the very same key is stored encrypted and has been opened there. */
function dropPlainKey(added: readonly Added[]): void {
  const storage = getStorageOrNull();
  if (!storage) return;
  try {
    const plain = parseSecretKeyInput(storage.getItem(LEGACY_INSTANT_STORAGE_KEY) ?? "");
    if (!plain) return;
    const address = publicKeyFromSecret(plain);
    plain.fill(0);
    const copy = added.filter(({ wallet, proven }) => proven && wallet.publicKey === address);
    if (copy.length === 0 || !areStored(copy)) return;
    storage.removeItem(LEGACY_INSTANT_STORAGE_KEY);
    if (storage.getItem(LEGACY_INSTANT_STORAGE_KEY) === null) return;
  } catch {
    // It is still there.
  }
  lastStorageError = PLAIN_COPY_LEFT_ERROR;
}

/**
 * Stores wallets and opens one of them. Another tab may write at the very same moment and not know of them, so they are
 * looked for once more a moment later, and put beside what that tab has stored if they are gone.
 */
async function storeAndOpen(added: readonly Added[], address: string, secret: Uint8Array): Promise<InstantWalletRecord> {
  const save = () => changeSlot((slot) => withWallets(vaultToFill(slot, added), added, address));
  const entry = added.find(({ wallet, proven }) => proven && wallet.publicKey === address)!.text;
  return oneTabAtATime(async () => {
    save();
    const record = setUnlockedInMemory(address, secret, entry);
    notifyListeners();
    await pause(SETTLE_MS);
    for (let tries = 0; !areStored(added); tries++) {
      if (tries === SETTLE_TRIES) throw storageFailed(UNSAVED_ERROR);
      save();
      await pause(SETTLE_MS);
    }
    dropPlainKey(added);
    notifyListeners();
    return record;
  });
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

/** What the page has to show: the open wallet, or else what is stored. */
function statusOf(slot: Slot | null, open: boolean, plain: boolean): TradeWalletStatus {
  if (open) return "unlocked";
  if (slot?.kind === "unreadable") return "unreadable";
  if (slot?.kind === "vault" && slot.entries.length > 0) return activeIn(slot) === null ? "unreadable" : "locked";
  return plain ? "legacy_unencrypted" : "empty";
}

function computeSnapshot(): TradeWalletStateSnapshot {
  const slot = readStored();
  const vault = slot?.kind === "vault" ? slot : null;
  const stored = vault ? readableIn(vault).map(({ publicKey }) => publicKey) : [];
  const chosen = vault ? activeIn(vault) : null;
  const legacyPublicKey = readPlainAddress();
  const stray = readStrayText() === null ? 0 : 1;

  // The key goes from memory when another tab has chosen another wallet: it is stored. If the browser has lost it, this
  // is the last copy there is, and it stays until the person has saved it or locks the wallet.
  if (unlockedRecord && unlockedRecord.secret.every((byte) => byte === 0)) clearUnlockedInMemory();
  if (unlockedRecord && chosen !== unlockedRecord.address && stored.includes(unlockedRecord.address)) {
    clearUnlockedInMemory();
  }
  const open = unlockedRecord?.address ?? null;
  const unsaved = open !== null && slot !== null && !stored.includes(open);
  const status = statusOf(slot, open !== null, legacyPublicKey !== null);
  const publicKey = open ?? chosen ?? (status === "legacy_unencrypted" ? legacyPublicKey : null);
  const newer = slot?.kind === "unreadable" && slot.newer;

  let storageError = lastStorageError;
  if (slot === null) storageError ??= UNREAD_STORAGE_ERROR;
  else if (unsaved) storageError ??= LOST_WALLET_ERROR;
  else if (status === "unreadable") storageError ??= newer ? NEWER_ERROR : UNREADABLE_ERROR;

  return {
    status,
    publicKey,
    origin: getCurrentOrigin(),
    storageError,
    envelopeVersion: vault && chosen ? vault.version : status === "legacy_unencrypted" ? 1 : null,
    wallets: stored.length
      ? stored.map((one) => ({ publicKey: one, isActive: one === publicKey, isUnlocked: one === open }))
      : EMPTY_WALLETS,
    legacyPublicKey,
    unreadable: stray + (slot?.kind === "unreadable" ? 1 : vault ? unreadableIn(vault) : 0),
    newer,
    unsaved,
    backedUp: publicKey !== null && readBackedUp().includes(publicKey),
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
    cachedSnapshot.unreadable === next.unreadable &&
    cachedSnapshot.newer === next.newer &&
    cachedSnapshot.unsaved === next.unsaved &&
    cachedSnapshot.backedUp === next.backedUp &&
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
  const passphraseBytes = toArrayBuffer(new TextEncoder().encode(passcode));
  const keyMaterial = await cryptoObj.subtle.importKey("raw", passphraseBytes, "PBKDF2", false, ["deriveKey"]);
  new Uint8Array(passphraseBytes).fill(0);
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
    throw new Error("This private key is damaged. Copy it again, all of it.");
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

  // A key has at most 88 letters. Anything much longer is something else and not worth decoding.
  if (trimmed.length > 100) return null;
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
  const plain = toArrayBuffer(secret);
  const encryptedBuf = await cryptoObj.subtle.encrypt({ name: "AES-GCM", iv: toArrayBuffer(iv) }, aesKey, plain);
  new Uint8Array(plain).fill(0);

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

/** Opens an entry with a passcode and checks that it holds the whole key of its address. Null if the passcode does not fit. */
async function openEnvelope(wallet: EncryptedWalletEnvelope, passcode: string): Promise<Uint8Array | null> {
  let secret: Uint8Array;
  try {
    secret = await decryptSecretKey(wallet, passcode);
  } catch (err) {
    if (err instanceof TradeWalletPasscodeError) return null;
    throw err;
  }
  try {
    const { address, secret: validated } = await validateSolanaKeypairBytes(secret);
    return address === wallet.publicKey ? validated : null;
  } catch {
    return null;
  } finally {
    secret.fill(0);
  }
}

/** Encrypts a key and opens it again with the same passcode. What does not open now must not be the only copy later. */
async function sealSecretKey(secret: Uint8Array, passcode: string): Promise<Added> {
  const wallet = await encryptSecretKey(secret, passcode);
  const opened = await openEnvelope(wallet, passcode);
  const same = opened !== null && opened.every((byte, i) => byte === secret[i]);
  opened?.fill(0);
  if (!same) throw new Error("This browser did not encrypt the wallet correctly. Nothing was changed.");
  return { text: JSON.stringify(wallet), wallet, proven: true };
}

/** Returns the current trade wallet status without reading or exposing decrypted secret bytes. */
export function getTradeWalletStatus(): TradeWalletStatus {
  return refreshSnapshot().status;
}

/** Returns a stable snapshot of the encrypted trade wallet state for React `useSyncExternalStore`. */
export function getTradeWalletState(): TradeWalletStateSnapshot {
  return refreshSnapshot();
}

let hearsOtherTabs = false;

/** Follows what other tabs store, so that no tab goes on showing a wallet that another one has removed or switched away from. */
function hearOtherTabs(): void {
  if (hearsOtherTabs || typeof window === "undefined" || typeof window.addEventListener !== "function") return;
  hearsOtherTabs = true;
  window.addEventListener("storage", ({ key, newValue }) => {
    if (key === REMOVED_STORAGE_KEY && newValue !== null && newValue === unlockedRecord?.address) clearUnlockedInMemory();
    // Without a key the whole storage was cleared.
    if (key === null || key.startsWith("blood.instantWallet")) refreshTradeWalletState();
  });
}

/** Subscribes to trade wallet lock/unlock/switch/migration/storage-error state changes. */
export function subscribeTradeWallet(listener: () => void): () => void {
  hearOtherTabs();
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
    watchLeaving();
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
    if (readBack !== probe) return { ok: false, error: storageFailed(UNSAVED_ERROR).message };
    clearTradeWalletStorageError();
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof TradeWalletStorageError ? err.message : storageFailed(UNSAVED_ERROR, err).message };
  }
}

/** Returns true when a legacy v1 unencrypted plaintext key is detected in browser storage. */
export function hasLegacyPlaintextWallet(): boolean {
  return readPlainAddress() !== null;
}

/** The unencrypted key of the first version, for somebody who wants to save it before it is encrypted. */
export function exportLegacySecretKey(): string | null {
  const keys = readPlainKeys();
  const text = keys.length > 0 ? encodeSecretKey(keys[0]) : null;
  for (const key of keys) key.fill(0);
  return text;
}

/** Returns the active wallet's encrypted envelope (public key + ciphertext metadata only), or null. */
export function getStoredEncryptedEnvelope(): EncryptedWalletEnvelope | null {
  const slot = readStored();
  if (slot?.kind !== "vault") return null;
  const active = activeIn(slot);
  return readableIn(slot).find(({ publicKey }) => publicKey === active) ?? null;
}

/** What is stored, letter by letter, whether or not this page can read it. */
export function exportStoredText(): string | null {
  try {
    const texts = [getStorageOrNull()?.getItem(INSTANT_STORAGE_KEY), readStrayText()].filter((text) => text);
    return texts.length > 0 ? texts.join("\n") : null;
  } catch {
    return null;
  }
}

/** What a pasted backup holds: how many wallets this page can take from it, and how many it cannot read. Null if it is none. */
export function readBackup(backup: string): { wallets: number; unreadable: number } | null {
  const slot = readSlot(backup);
  return slot.kind === "vault" ? { wallets: readableIn(slot).length, unreadable: unreadableIn(slot) } : null;
}

/**
 * Exports the encrypted vault JSON string for safe backup or cross-origin transfer.
 * Pass `publicKey` to export a single wallet's v2 envelope, or omit to export the full stored vault.
 * Of an open wallet that the browser has lost, this page still has the encrypted entry.
 */
export function exportEncryptedBackup(publicKey?: string): string | null {
  const slot = readStored();
  const vault = slot?.kind === "vault" && activeIn(slot) !== null ? slot : null;
  const open = unlockedRecord?.address;
  const stored = vault?.entries.find(({ wallet }) => wallet && wallet.publicKey === (publicKey ?? open ?? activeIn(vault)));
  if (!stored && open && (publicKey ?? open) === open) return unlockedEntry;
  if (publicKey) return stored?.text ?? null;
  return vault && getStorageOrNull()!.getItem(INSTANT_STORAGE_KEY);
}

/**
 * Generates a fresh Solana keypair, encrypts it with AES-256-GCM, appends it to the multi-wallet vault
 * without overwriting any existing wallets, verifies storage persistence, and unlocks it in memory.
 */
export async function createEncryptedTradeWallet(passcode: string): Promise<InstantWalletRecord> {
  validatePasscode(passcode);
  refuseUnlessFillable();
  const { Keypair } = await import("@solana/web3.js");
  const kp = Keypair.generate();
  const secret = new Uint8Array(kp.secretKey);

  try {
    return await storeAndOpen([await sealSecretKey(secret, passcode)], kp.publicKey.toBase58(), secret);
  } finally {
    secret.fill(0);
  }
}

/**
 * Imports an encrypted v2 single-wallet or v3 multi-wallet JSON backup and unlocks the wallet that the passcode opens (the
 * backup's active one, if it opens that). The other wallets in it come along, as they may have passcodes of their own. A
 * wallet that is in this browser already is replaced only if the passcode has just opened the copy in the backup.
 */
export async function importEncryptedBackup(backupJson: string, passcode: string): Promise<InstantWalletRecord> {
  const backup = readSlot(backupJson);
  if (backup.kind === "unreadable" && backup.newer) throw new Error(NEWER_BACKUP_ERROR);
  if (backup.kind !== "vault" || activeIn(backup) === null) throw new Error(INVALID_BACKUP_ERROR);
  refuseUnlessFillable();

  const found = await Promise.all(
    backup.entries.map(async ({ text, wallet }) => wallet && { text, wallet, secret: await openEnvelope(wallet, passcode) }),
  );
  const wallets = found.filter((one) => one !== null);
  try {
    const opened = wallets.filter(({ secret }) => secret !== null);
    const target = opened.find(({ wallet }) => wallet.publicKey === backup.active) ?? opened[0];
    if (!target) throw new TradeWalletPasscodeError(WRONG_PASSCODE_ERROR);
    const record = await storeAndOpen(
      wallets.map(({ text, wallet, secret }) => ({ text, wallet, proven: secret !== null })),
      target.wallet.publicKey,
      target.secret!,
    );
    noteBackedUp(wallets.map(({ wallet }) => wallet.publicKey));
    return record;
  } finally {
    for (const { secret } of wallets) secret?.fill(0);
  }
}

/**
 * Validates and imports a Solana private key (Base58 or 64-byte JSON array) or an encrypted v2/v3 backup JSON,
 * stores ONLY the AES-256-GCM encrypted envelope in the multi-wallet vault with read-back verification
 * (preserving all existing wallets), and unlocks it in memory. Whoever has the private key of a wallet that is stored
 * here sets a new passcode for it this way.
 */
export async function importEncryptedTradeWallet(secretInput: string, passcode: string): Promise<InstantWalletRecord> {
  if (typeof secretInput !== "string" || secretInput.trim().length === 0) {
    throw new Error(INVALID_SECRET_INPUT_ERROR);
  }

  const trimmed = secretInput.trim();
  if (trimmed.startsWith("{")) {
    return importEncryptedBackup(trimmed, passcode);
  }

  validatePasscode(passcode);
  const bytes = parseSecretKeyInput(trimmed);
  if (!bytes) throw new Error(INVALID_SECRET_INPUT_ERROR);

  try {
    const { address, secret } = await validateSolanaKeypairBytes(bytes);
    try {
      const record = await storeAndOpen([await sealSecretKey(secret, passcode)], address, secret);
      noteBackedUp([address]);
      return record;
    } finally {
      secret.fill(0);
    }
  } finally {
    bytes.fill(0);
  }
}

/**
 * Decrypts the active (or specified `targetPublicKey`) encrypted wallet with `passcode`,
 * switches `activePublicKey` to it if different, and holds the secret key strictly in in-memory module state.
 */
export async function unlockTradeWallet(passcode: string, targetPublicKey?: string): Promise<InstantWalletRecord> {
  const slot = readStored();
  if (slot === null) throw storageFailed(UNREAD_STORAGE_ERROR);
  const address = slot.kind === "vault" ? (targetPublicKey ?? activeIn(slot)) : null;
  if (slot.kind === "unreadable" || (slot.kind === "vault" && slot.entries.length > 0 && activeIn(slot) === null)) {
    throw new TradeWalletUnreadableError(slot.kind === "unreadable" && slot.newer);
  }
  if (slot.kind !== "vault" || address === null) {
    if (hasLegacyPlaintextWallet()) {
      throw new Error("This wallet is not encrypted yet. Set a passcode for it first.");
    }
    throw new Error("There is no wallet in this browser yet.");
  }

  const entries = slot.entries.flatMap(({ text, wallet }) => (wallet?.publicKey === address ? { text, wallet } : []));
  if (entries.length === 0) {
    throw new Error("This wallet is no longer in this browser.");
  }

  let opened: { text: string; secret: Uint8Array } | null = null;
  for (const { text, wallet } of entries) {
    const secret = await openEnvelope(wallet, passcode);
    if (secret) {
      opened = { text, secret };
      break;
    }
  }
  if (!opened) throw new TradeWalletPasscodeError(WRONG_PASSCODE_ERROR);

  const { text, secret } = opened;
  try {
    return await oneTabAtATime(async () => {
      chooseStored(address);
      const record = setUnlockedInMemory(address, secret, text);
      lastStorageError = null;
      notifyListeners();
      return record;
    });
  } finally {
    secret.fill(0);
  }
}

/** Switches to another encrypted wallet in the vault and unlocks it with its passcode. */
export async function switchTradeWallet(publicKey: string, passcode: string): Promise<InstantWalletRecord> {
  return unlockTradeWallet(passcode, publicKey);
}

/** Names a wallet of the vault as the chosen one. Changes nothing if it is that already or is not there. */
function chooseStored(publicKey: string): void {
  changeSlot((slot) => {
    if (slot.kind !== "vault" || activeIn(slot) === publicKey) return null;
    return slot.entries.some(({ wallet }) => wallet?.publicKey === publicKey) ? { ...slot, active: publicKey } : null;
  });
}

/** Changes the selected active wallet in the vault without unlocking it; locks memory if switching away from the unlocked wallet. */
export function selectActiveTradeWallet(publicKey: string): void {
  const slot = readStored();
  if (slot?.kind !== "vault" || !readableIn(slot).some((wallet) => wallet.publicKey === publicKey)) {
    throw new Error("This wallet is no longer in this browser.");
  }
  chooseStored(publicKey);
  if (unlockedRecord && unlockedRecord.address !== publicKey) {
    clearUnlockedInMemory();
  }
  notifyListeners();
}

/**
 * Removes a single encrypted wallet from the multi-wallet vault without touching any other saved wallets, and forgets its
 * key if it is open. Other tabs are told that this is meant, so that they forget it as well. A wallet of which nobody has a
 * copy stays, whatever its balance seems to be: a deposit may be on its way, and a list of tokens may not have come.
 */
export function removeEncryptedTradeWallet(publicKey: string): void {
  if (!readBackedUp().includes(publicKey)) throw new Error("Copy its backup first. Without it nobody can get this wallet back.");
  const storage = getStorageOrNull();
  try {
    storage?.setItem(REMOVED_STORAGE_KEY, publicKey);
  } catch {
    // Another tab that has this wallet open then says that it is no longer stored.
  }
  try {
    changeSlot((slot) => {
      if (slot.kind !== "vault") return null;
      const entries = slot.entries.filter(({ wallet }) => wallet?.publicKey !== publicKey);
      if (entries.length === slot.entries.length) return null;
      const next = { ...slot, entries };
      return { ...next, active: activeIn(next) ?? "" };
    });
  } finally {
    try {
      storage?.removeItem(REMOVED_STORAGE_KEY);
    } catch {
      // It names a wallet that is gone and does no harm.
    }
  }
  if (unlockedRecord?.address === publicKey) clearUnlockedInMemory();
  writeBackedUp(readBackedUp().filter((one) => one !== publicKey));
  notifyListeners();
}

/** Stores the open wallet once more, after the browser has lost it. Its entry is encrypted with the passcode it had. */
export function saveOpenTradeWallet(): void {
  const entry = unlockedEntry && readSlot(unlockedEntry);
  if (!unlockedRecord || !unlockedEntry || !entry || entry.kind !== "vault") {
    throw new Error("No wallet is open in this page.");
  }
  const added: Added[] = [{ text: unlockedEntry, wallet: entry.entries[0].wallet!, proven: true }];
  const { address } = unlockedRecord;
  changeSlot((slot) => withWallets(vaultToFill(slot, added), added, address));
  notifyListeners();
}

/**
 * Locks the trade wallet by zeroing all in-memory secret bytes immediately. A wallet that the browser has lost is stored
 * again first. If that fails it stays open and the page says why, because locking it would destroy the last copy of its key.
 */
export function lockTradeWallet(): void {
  if (refreshSnapshot().unsaved) {
    try {
      saveOpenTradeWallet();
    } catch {
      return;
    }
  }
  clearUnlockedInMemory();
  notifyListeners();
}

/**
 * Encrypts every detected legacy v1 plaintext key with AES-256-GCM (PBKDF2-SHA256, 210,000 iterations),
 * preserves any existing encrypted wallets, verifies exact read-back persistence in `localStorage`,
 * then permanently removes the legacy plaintext entry for that exact verified address.
 */
export async function migrateLegacyPlaintextWallet(passcode: string): Promise<InstantWalletRecord> {
  validatePasscode(passcode);
  const keys = readPlainKeys();
  if (keys.length === 0) {
    throw new Error("There is no unencrypted wallet in this browser.");
  }

  const secrets: Uint8Array[] = [];
  try {
    const added: Added[] = [];
    for (const key of keys) {
      const { secret } = await validateSolanaKeypairBytes(key);
      secrets.push(secret);
      added.push(await sealSecretKey(secret, passcode));
    }
    return await storeAndOpen(added, added[0].wallet.publicKey, secrets[0]);
  } finally {
    for (const key of [...keys, ...secrets]) key.fill(0);
  }
}

/**
 * Creates a new encrypted Instant Trade Wallet. Requires a passcode of at least 6 characters at compile time and runtime.
 */
export async function createInstantWallet(passcode: string): Promise<InstantWalletRecord> {
  return createEncryptedTradeWallet(passcode);
}

/**
 * Imports and encrypts an Instant Trade Wallet. Requires a passcode of at least 6 characters at compile time and runtime.
 */
export async function importInstantWallet(input: string, passcode: string): Promise<InstantWalletRecord> {
  return importEncryptedTradeWallet(input, passcode);
}

/**
 * Returns the unlocked in-memory trade wallet record, or `null` when locked, unmigrated, or absent, or when another tab
 * has chosen another wallet since. Never loads or exposes unencrypted plaintext keys from `localStorage`.
 */
export function loadInstantWallet(): InstantWalletRecord | null {
  if (!unlockedRecord) return null;
  refreshSnapshot();
  return unlockedRecord;
}

/** Exports the unlocked in-memory secret key as canonical Base58, or `null` when locked or absent. */
export function exportInstantSecretKey(): string | null {
  const record = loadInstantWallet();
  return record ? encodeSecretKey(record.secret) : null;
}

/** Signs a legacy `Transaction` or `VersionedTransaction` locally with the unlocked key of the wallet that pays for it. */
export async function signWithSecret<T>(transaction: T, secret: Uint8Array): Promise<T> {
  if (secret.length !== SECRET_KEY_BYTES) {
    throw new Error("Solana secret key must be exactly 64 bytes.");
  }
  if (secret.every((byte) => byte === 0)) {
    throw new Error("Trade wallet is locked. Unlock with your passcode to sign.");
  }

  const web3 = await import("@solana/web3.js");
  if (secret.every((byte) => byte === 0)) {
    throw new Error("Trade wallet is locked. Unlock with your passcode to sign.");
  }
  const keypair = web3.Keypair.fromSecretKey(secret, { skipValidation: false });

  if (transaction instanceof web3.VersionedTransaction) {
    if (!transaction.message.staticAccountKeys[0]?.equals(keypair.publicKey)) throw new Error(OTHER_PAYER_ERROR);
    transaction.sign([keypair]);
    return transaction;
  }

  if (transaction instanceof web3.Transaction) {
    if (!transaction.feePayer?.equals(keypair.publicKey)) throw new Error(OTHER_PAYER_ERROR);
    transaction.partialSign(keypair);
    return transaction;
  }

  throw new Error("Unsupported transaction type for instant signing.");
}
