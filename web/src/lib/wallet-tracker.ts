// Pure Live Wallet Tracker persistence, validation, X-Ray event bridge, and Solana logsNotification classifier.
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
  ok: boolean;
  timestamp: number;
}

const BASE58_ADDRESS_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g;
const MAX_LABEL_LENGTH = 24;

const PROGRAM_LINE_RE = /^Program ([1-9A-HJ-NP-Za-km-z]{32,44})\b/;
const TRANSFER_INSTRUCTION_RE = /\bInstruction:\s*Transfer(?:Checked)?\b/i;
const NON_TRANSFER_TOKEN_INSTRUCTION_RE =
  /\bInstruction:\s*(?:Approve|ApproveChecked|Revoke|Burn|BurnChecked|CloseAccount|MintTo|MintToChecked|SetAuthority|InitializeMint|InitializeMint2|InitializeAccount|InitializeAccount2|InitializeAccount3|FreezeAccount|ThawAccount|SyncNative)\b/i;

const PUMP_PROGRAMS: readonly string[] = [
  "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P", // Pump.fun bonding curve
  "pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA", // PumpSwap AMM
  "pfeeUxB6jkeY1Hxd7CsFCAjcbHA9rWtchMGdZ6VojVZ", // Pump.fun Fees
  "MAyhSmzXzV1pTf7LsNkrNwkWKTo4ougAJ1PPg47MD4e", // Pump.fun Mayhem
];

const SWAP_PROGRAMS: readonly string[] = [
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
];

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

function classifyLogLines(logs: readonly string[]): { action: TrackedActionKind; actionLabel: string } {
  for (const line of logs) {
    for (const programId of PUMP_PROGRAMS) {
      if (line.includes(programId)) {
        return { action: "pump", actionLabel: "Pump.fun" };
      }
    }
  }

  for (const line of logs) {
    for (const programId of SWAP_PROGRAMS) {
      if (line.includes(programId)) {
        return { action: "swap", actionLabel: "DEX Swap" };
      }
    }
  }

  let hasExplicitTransfer = false;
  let hasNonTransferTokenInstruction = false;
  let hasTransferProgram = false;
  let hasOtherProgram = false;

  for (const line of logs) {
    if (TRANSFER_INSTRUCTION_RE.test(line)) {
      hasExplicitTransfer = true;
    } else if (NON_TRANSFER_TOKEN_INSTRUCTION_RE.test(line)) {
      hasNonTransferTokenInstruction = true;
    }

    const match = PROGRAM_LINE_RE.exec(line);
    if (match) {
      const programId = match[1];
      if (TRANSFER_PROGRAMS.has(programId)) {
        hasTransferProgram = true;
      } else if (!HELPER_PROGRAMS.has(programId)) {
        hasOtherProgram = true;
      }
    }
  }

  if (hasExplicitTransfer || (hasTransferProgram && !hasOtherProgram && !hasNonTransferTokenInstruction)) {
    return { action: "transfer", actionLabel: "Transfer" };
  }

  return { action: "tx", actionLabel: "On-chain tx" };
}

/**
 * Parses and classifies a standard Solana JSON-RPC `logsNotification` frame
 * from `wss://node.bloodclient.app/ws` into a normalized `TrackedActivityEvent`.
 */
export function classifyLogsNotification(
  wallet: TrackedWallet,
  msg: unknown,
  now?: number,
): TrackedActivityEvent | null {
  if (!msg || typeof msg !== "object" || Array.isArray(msg)) return null;
  const frame = msg as Record<string, unknown>;
  if (frame.method !== "logsNotification") return null;

  const params = frame.params;
  if (!params || typeof params !== "object" || Array.isArray(params)) return null;

  const result = (params as Record<string, unknown>).result;
  if (!result || typeof result !== "object" || Array.isArray(result)) return null;

  const resultObj = result as Record<string, unknown>;
  const value = resultObj.value;
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;

  const valueObj = value as Record<string, unknown>;
  const rawSig = typeof valueObj.signature === "string" ? valueObj.signature.trim() : "";
  if (rawSig.length < 8 || rawSig.length > 128 || /\s/.test(rawSig)) return null;

  const context =
    resultObj.context && typeof resultObj.context === "object" && !Array.isArray(resultObj.context)
      ? (resultObj.context as Record<string, unknown>)
      : null;
  const rawSlot = context?.slot ?? resultObj.slot;
  const slot =
    typeof rawSlot === "number" && Number.isFinite(rawSlot) && rawSlot >= 0
      ? Math.floor(rawSlot)
      : 0;

  const ok = valueObj.err === null || valueObj.err === undefined;
  const logs = Array.isArray(valueObj.logs)
    ? valueObj.logs.filter((entry): entry is string => typeof entry === "string")
    : [];

  const { action, actionLabel } = classifyLogLines(logs);
  const timestamp =
    typeof now === "number" && Number.isFinite(now) ? Math.floor(now) : Date.now();
  const walletAddress = wallet.address.trim();

  return {
    id: `${walletAddress}:${rawSig}`,
    wallet: walletAddress,
    label: normalizeLabel(wallet.label, walletAddress),
    signature: rawSig,
    slot,
    action,
    actionLabel,
    ok,
    timestamp,
  };
}
