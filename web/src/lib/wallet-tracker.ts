// The tracked wallets: the list in this browser, what our RPC is asked about them, and what is new in its answers.
// Kept free of `"use client"`, React, and path aliases so Node unit tests (`node --test`) import it directly.

export const TRACKED_WALLETS_STORAGE_KEY = "blood.trackedWallets.v1";
export const MAX_TRACKED_WALLETS = 25;
export const MAX_TRACKED_EVENTS = 60;
export const WALLET_TRACKER_CHANGE_EVENT = "blood:tracked-wallets-change";
export const WALLET_XRAY_OPEN_EVENT = "blood:open-wallet-xray";
export const WALLET_TRACKER_TOGGLE_EVENT = "blood:toggle-wallet-tracker";

export interface TrackedWallet {
  address: string;
  label: string;
  addedAt: number;
}

export type TrackedActionKind = "pump" | "swap" | "transfer" | "tx";

export interface TrackedActivityEvent {
  id: string;
  wallet: string;
  label: string;
  signature: string;
  slot: number;
  action: TrackedActionKind;
  actionLabel: string;
  /** Null as long as nobody has said how it ended. That takes up to a minute after its block. */
  ok: boolean | null;
  timestamp: number;
}

/** A transaction out of a wallet's list. `at` is the time of its block in milliseconds. */
export interface ListedTransaction {
  signature: string;
  slot: number;
  at: number | null;
  ok: boolean | null;
}

/** One that was not in the list before. The first look at a wallet is quiet: what was there already is no news. */
export interface NewTransaction extends ListedTransaction {
  wallet: TrackedWallet;
  quiet: boolean;
}

/** How many of a wallet's transactions a look lists, and how many new ones of them are shown at most. */
const LISTED = 10;
const SHOWN = 5;
const SEEN_MAX = 2_000;

const BASE58_ADDRESS_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g;
const MAX_LABEL_LENGTH = 24;

const SIGNATURE_RE = /^[1-9A-HJ-NP-Za-km-z]{64,88}$/;
const TRANSFER_RE = /^transfer/i;

const PUMP_PROGRAMS = new Set<string>([
  "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P", // Pump.fun bonding curve
  "pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA", // PumpSwap AMM
  "pfeeUxB6jkeY1Hxd7CsFCAjcbHA9rWtchMGdZ6VojVZ", // Pump.fun Fees
  "MAyhSmzXzV1pTf7LsNkrNwkWKTo4ougAJ1PPg47MD4e", // Pump.fun Mayhem
]);

const SWAP_PROGRAMS = new Set<string>([
  "PLafnwrJGwLXdytfQE37dTrVnjRii9gbGUkt88ioFqm", // Blood AMM
  "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4", // Jupiter v6
  "JUP4Fb2cqiRUcaTHdrPC8h2gNsA2ETXiPDD33WcGuJB", // Jupiter v4
  "675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8", // Raydium AMM v4
  "5quBtoiQqxF9Jv6KYKctB59NT3gtJD2Y65kdnB1Uev3h", // Raydium Stable
  "CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C", // Raydium CPMM
  "CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK", // Raydium CLMM
  "routeUGWgWzqBWFcrCfv8tritsqukccJPu3q5GPP3xS", // Raydium Route
  "LanMV9sAd7wArD4vJFi2qDdfnVhFxYSUg6eADduJ3uj", // Raydium LaunchLab
  "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo", // Meteora DLMM
  "cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG", // Meteora DAMM v2
  "Eo7WjKq67rjJQSZxS6z3YkapzY3eMj6Xy8X5EQVn5UaB", // Meteora Pools
  "dbcij3LWUppWqq96dh6gJWwBifmcGfLSB5D4DuSMaqN", // Meteora DBC
  "whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc", // Orca Whirlpool
  "PhoeNiXZ8ByJGLkxNfZRnkUfjvmuYqLR89jjFHGqdXY", // Phoenix
  "opnb2LAfJYbRMAHHvqjCwQxanZn7ReEHp1k81EohpZb", // OpenBook v2
  "MoonCVVNZFSYkqNXP6bxHLPL6QQJiMagDL3qcqUQTrG", // Moonshot
  "boop8hVGQGqehUK2iVEMEnMrL5RbjywRzHKBmBE7ry4", // Boop
  "6m2CDdhRgxpH4WjvdzxAYbGxwdGUz5MziiL5jek2kBma", // OKX DEX
  "HV1KXxWFaSeriyFvXyx48FqG9BoFbfinB8njCJonqP7K", // OKX Router
  "DF1ow4tspfHX9JwWJsAb9epbkA8hmpSEAtxXy1V27QBH", // DFlow
]);

const TRANSFER_PROGRAMS = new Set<string>([
  "11111111111111111111111111111111", // System Program
  "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", // SPL Token
  "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb", // Token-2022
]);

const HELPER_PROGRAMS = new Set<string>([
  "ComputeBudget111111111111111111111111111111", // Compute Budget
  "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL", // Associated Token Account
]);

function shortAddress(address: string): string {
  if (address.length <= 9) return address;
  return `${address.slice(0, 4)}…${address.slice(-4)}`;
}

function normalizeLabel(label: string | undefined, address: string): string {
  if (typeof label === "string") {
    const cleaned = label.replace(CONTROL_CHARS_RE, "").trim().slice(0, MAX_LABEL_LENGTH);
    if (cleaned.length > 0) return cleaned;
  }
  return shortAddress(address);
}

function getStorage(): Storage | null {
  if (typeof window !== "undefined") {
    try {
      const storage = window.localStorage;
      if (storage && typeof storage.getItem === "function" && typeof storage.setItem === "function") {
        return storage;
      }
    } catch {
      return null;
    }
    return null;
  }

  // Allow Node unit tests to attach a plain mock via Object.defineProperty(globalThis, "localStorage", { value }).
  try {
    const desc = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    if (desc && "value" in desc && desc.value) {
      const storage = desc.value as Storage;
      if (typeof storage.getItem === "function" && typeof storage.setItem === "function") {
        return storage;
      }
    }
  } catch {
    return null;
  }
  return null;
}

function dispatchWindowEvent(name: string, detail?: unknown): void {
  if (typeof window === "undefined" || typeof window.dispatchEvent !== "function") return;
  try {
    const event =
      typeof CustomEvent === "function"
        ? new CustomEvent(name, detail !== undefined ? { detail } : undefined)
        : new Event(name);
    window.dispatchEvent(event);
  } catch {
    // Ignore event dispatch failures in restricted or partially mocked environments.
  }
}

function sanitizeWalletList(raw: unknown): TrackedWallet[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const result: TrackedWallet[] = [];

  for (const item of raw) {
    if (result.length >= MAX_TRACKED_WALLETS) break;
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const address = typeof obj.address === "string" ? obj.address.trim() : "";
    if (!isValidSolanaAddress(address) || seen.has(address)) continue;

    seen.add(address);
    const label = normalizeLabel(typeof obj.label === "string" ? obj.label : undefined, address);
    const addedAt =
      typeof obj.addedAt === "number" && Number.isFinite(obj.addedAt) && obj.addedAt >= 0
        ? Math.floor(obj.addedAt)
        : 0;

    result.push({ address, label, addedAt });
  }

  return result;
}

/** Validates a strict Base58 Solana public key (32–44 characters, no whitespace). */
export function isValidSolanaAddress(value: string): boolean {
  return typeof value === "string" && BASE58_ADDRESS_RE.test(value);
}

/** Loads tracked wallets from browser localStorage safely (SSR-safe and resilient against corrupt JSON). */
export function loadTrackedWallets(): TrackedWallet[] {
  const storage = getStorage();
  if (!storage) return [];
  try {
    const raw = storage.getItem(TRACKED_WALLETS_STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    return sanitizeWalletList(parsed);
  } catch {
    return [];
  }
}

/** Persists tracked wallets to browser localStorage and notifies same-tab listeners. */
export function saveTrackedWallets(wallets: readonly TrackedWallet[]): void {
  const normalized = sanitizeWalletList(wallets);
  const storage = getStorage();
  if (storage) {
    try {
      storage.setItem(TRACKED_WALLETS_STORAGE_KEY, JSON.stringify(normalized));
    } catch {
      // Ignore storage quota or private-mode write errors.
    }
  }
  dispatchWindowEvent(WALLET_TRACKER_CHANGE_EVENT, { wallets: normalized });
}

/** Adds a Solana wallet to the tracked list, deduplicating and enforcing the 25-wallet cap. */
export function addTrackedWallet(
  address: string,
  label?: string,
): { ok: boolean; wallets: TrackedWallet[]; reason?: string } {
  const trimmed = typeof address === "string" ? address.trim() : "";
  const current = loadTrackedWallets();

  if (!isValidSolanaAddress(trimmed)) {
    return {
      ok: false,
      wallets: current,
      reason: "Enter a valid Solana wallet address.",
    };
  }

  if (current.some((wallet) => wallet.address === trimmed)) {
    return {
      ok: false,
      wallets: current,
      reason: "Wallet is already tracked.",
    };
  }

  if (current.length >= MAX_TRACKED_WALLETS) {
    return {
      ok: false,
      wallets: current,
      reason: `Maximum of ${MAX_TRACKED_WALLETS} tracked wallets reached.`,
    };
  }

  const entry: TrackedWallet = {
    address: trimmed,
    label: normalizeLabel(label, trimmed),
    addedAt: Date.now(),
  };
  const next = [entry, ...current];
  saveTrackedWallets(next);
  return { ok: true, wallets: next };
}

/** Removes a wallet from the tracked list and persists the updated list. */
export function removeTrackedWallet(address: string): TrackedWallet[] {
  const trimmed = typeof address === "string" ? address.trim() : "";
  const current = loadTrackedWallets();
  if (!trimmed) return current;

  const next = current.filter((wallet) => wallet.address !== trimmed);
  if (next.length !== current.length) {
    saveTrackedWallets(next);
  }
  return next;
}

/** Updates the display label of a tracked wallet (trimmed to 24 chars, falling back to short address). */
export function renameTrackedWallet(address: string, label: string): TrackedWallet[] {
  const trimmed = typeof address === "string" ? address.trim() : "";
  const current = loadTrackedWallets();
  if (!trimmed) return current;

  const idx = current.findIndex((wallet) => wallet.address === trimmed);
  if (idx === -1) return current;

  const nextLabel = normalizeLabel(label, trimmed);
  const next = current.map((wallet, i) =>
    i === idx ? { ...wallet, label: nextLabel } : wallet,
  );
  saveTrackedWallets(next);
  return next;
}

/** Checks whether a wallet address is currently tracked. */
export function isWalletTracked(
  address: string,
  wallets?: readonly TrackedWallet[],
): boolean {
  const trimmed = typeof address === "string" ? address.trim() : "";
  if (!trimmed) return false;
  const list = wallets ?? loadTrackedWallets();
  return list.some((wallet) => wallet.address === trimmed);
}

/** Dispatches a global browser event so any component can open the Wallet X-Ray drawer for an address. */
export function openWalletXRay(address: string): void {
  const trimmed = typeof address === "string" ? address.trim() : "";
  if (!isValidSolanaAddress(trimmed)) return;
  dispatchWindowEvent(WALLET_XRAY_OPEN_EVENT, { address: trimmed });
}

/** Dispatches a global browser event to toggle the Live Wallet Tracker panel from the top header. */
export function toggleWalletTracker(): void {
  dispatchWindowEvent(WALLET_TRACKER_TOGGLE_EVENT);
}

// What our RPC is asked. The list goes up to the newest block: a wallet's transaction stands in it a moment after it was made,
// while the value of its account comes with the next snapshot, a minute or two later.

type Raw = Record<string, unknown>;
const record = (value: unknown): Raw | null => (value && typeof value === "object" && !Array.isArray(value) ? (value as Raw) : null);
const whole = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0);

/** The newest transactions of every wallet in one question, those as well of which nobody knows yet how they ended. */
export function askLists(wallets: readonly TrackedWallet[]): object[] {
  const options = { limit: LISTED, includeUnverified: true, commitment: "confirmed" };
  return wallets.map(({ address }, id) => ({ jsonrpc: "2.0", id, method: "getSignaturesForAddress", params: [address, options] }));
}

/** What is in these transactions. */
export function askTransactions(signatures: readonly string[]): object[] {
  const options = { encoding: "jsonParsed", maxSupportedTransactionVersion: 1, includeUnverified: true, commitment: "confirmed" };
  return signatures.map((signature, id) => ({ jsonrpc: "2.0", id, method: "getTransaction", params: [signature, options] }));
}

/** The answers in the order of the questions, whatever order they came in. What has none is null. */
export function readBatch(answer: unknown, size: number): unknown[] {
  const results: unknown[] = Array.from({ length: size }, () => null);
  for (const item of Array.isArray(answer) ? answer : []) {
    const one = record(item);
    if (one && typeof one.id === "number" && Number.isInteger(one.id) && one.id >= 0 && one.id < size && !one.error) results[one.id] = one.result ?? null;
  }
  return results;
}

/** A wallet's list, the newest first. Null if there was no answer, which is not the same as an empty one. */
export function readListed(list: unknown): ListedTransaction[] | null {
  if (!Array.isArray(list)) return null;
  return list.flatMap((item): ListedTransaction[] => {
    const one = record(item);
    const signature = typeof one?.signature === "string" ? one.signature : "";
    if (!one || !SIGNATURE_RE.test(signature)) return [];
    const known = "err" in one && one.execVerified !== false;
    return [{ signature, slot: whole(one.slot), at: whole(one.blockTime) * 1_000 || null, ok: known ? one.err === null : null }];
  });
}

/** What was not there at the look before. It remembers in `looked` and `seen`, so nothing comes twice. */
export function whatIsNew(wallets: readonly TrackedWallet[], lists: readonly (ListedTransaction[] | null)[], looked: Set<string>, seen: Set<string>): NewTransaction[] {
  const found = wallets.flatMap((wallet, i) => {
    const list = lists[i];
    if (!list) return [];
    const quiet = !looked.has(wallet.address);
    looked.add(wallet.address);
    const fresh = list.filter(({ signature }) => !seen.has(`${wallet.address}:${signature}`));
    for (const { signature } of fresh) seen.add(`${wallet.address}:${signature}`);
    return fresh.slice(0, SHOWN).map((one) => ({ ...one, wallet, quiet }));
  });
  for (const oldest of seen) {
    if (seen.size <= SEEN_MAX) break;
    seen.delete(oldest);
  }
  return found;
}

/** What a transaction did, told by the programs it names. */
export function classifyTransaction(transaction: unknown): { action: TrackedActionKind; actionLabel: string } {
  const message = record(record(record(transaction)?.transaction)?.message);
  const keys = (Array.isArray(message?.accountKeys) ? message.accountKeys : []).map((key) => (typeof key === "string" ? key : record(key)?.pubkey));
  if (keys.some((key) => typeof key === "string" && PUMP_PROGRAMS.has(key))) return { action: "pump", actionLabel: "Pump.fun" };
  if (keys.some((key) => typeof key === "string" && SWAP_PROGRAMS.has(key))) return { action: "swap", actionLabel: "Swap" };

  const calls = (Array.isArray(message?.instructions) ? message.instructions : [])
    .map(record)
    .filter((call): call is Raw => typeof call?.programId === "string" && !HELPER_PROGRAMS.has(call.programId));
  const moves = calls.some((call) => TRANSFER_RE.test(String(record(call.parsed)?.type ?? "")));
  if (moves && calls.every((call) => TRANSFER_PROGRAMS.has(String(call.programId)))) return { action: "transfer", actionLabel: "Transfer" };
  return { action: "tx", actionLabel: "Transaction" };
}

/** A line of the feed. */
export function activityOf({ wallet, signature, slot, at, ok }: NewTransaction, transaction: unknown, now = Date.now()): TrackedActivityEvent {
  return {
    id: `${wallet.address}:${signature}`,
    wallet: wallet.address,
    label: normalizeLabel(wallet.label, wallet.address),
    signature,
    slot,
    ...classifyTransaction(transaction),
    ok,
    timestamp: at ?? now,
  };
}

/** The feed with new lines in it, the newest first. */
export function withActivity(events: readonly TrackedActivityEvent[], fresh: readonly TrackedActivityEvent[]): TrackedActivityEvent[] {
  return [...fresh, ...events].sort((a, b) => b.slot - a.slot).slice(0, MAX_TRACKED_EVENTS);
}

/** The feed with how the open ones ended, as far as the lists know it by now. The same feed if they say nothing new. */
export function withOutcomes(events: TrackedActivityEvent[], wallets: readonly TrackedWallet[], lists: readonly (ListedTransaction[] | null)[]): TrackedActivityEvent[] {
  const ended = new Map<string, boolean | null>(wallets.flatMap(({ address }, i) => (lists[i] ?? []).filter(({ ok }) => ok !== null).map(({ signature, ok }) => [`${address}:${signature}`, ok] as const)));
  if (!events.some(({ id, ok }) => ok === null && ended.has(id))) return events;
  return events.map((event) => (event.ok === null && ended.has(event.id) ? { ...event, ok: ended.get(event.id) ?? null } : event));
}
