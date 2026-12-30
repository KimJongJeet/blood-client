import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type ExplorerAddressPosition,
  parseStateAddressAccount,
  parseStateAddressSignatures,
  parseStateAddressTokens,
} from "../src/lib/explorer-read.ts";
import {
  addTrackedWallet,
  classifyLogsNotification,
  isValidSolanaAddress,
  isWalletTracked,
  loadTrackedWallets,
  MAX_TRACKED_WALLETS,
  openWalletXRay,
  removeTrackedWallet,
  renameTrackedWallet,
  saveTrackedWallets,
  TRACKED_WALLETS_STORAGE_KEY,
  type TrackedWallet,
  WALLET_TRACKER_CHANGE_EVENT,
  WALLET_XRAY_OPEN_EVENT,
} from "../src/lib/wallet-tracker.ts";

const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

const WALLET_A = "PLaT9j1G4fh8iKeeevYCtmSy6yt1ZTdRCmDgjd9QAeE";
const WALLET_B = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
const WALLET_C = "7xH9W2u7EJdvoDxmheTrCL46TMByQAVMNXrAEUy77Bbi";
const WALLET_D = "5tzFkiKscXHK5ZXCGbXZxdw7gTjjD1mBwuoFbhUvuAi9";

const SIG_A = "5VERv8NMvzbJMEkV8xnrLkEaWRtSz9CosKDYjCJjBRnbJLgp8uirBgmQpjKhoR4tjF3ZpRzrFmBV6UjKdiSZkQUW";
const SIG_B = "4sGjMW1sUnHzSxGspuhpqLDx6wiyjNtZAMdL4VZHirAnRqrDCn4ZGs1oCAktWBgee5Z1z7Q2t7M6tE5wG4qT9n1a";
const SIG_C = "3mX9pL2vQ8rN5tY7wB4cK6jH1fD8sA2gP9eU3zM5xC7vN2bR4kW6qT8yF1hJ3dG5sL9pV2mN4cX6zB8rK1wQ7eA2";

const SYSTEM_PROGRAM = "11111111111111111111111111111111";
const SPL_TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const TOKEN_2022_PROGRAM = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
const COMPUTE_BUDGET_PROGRAM = "ComputeBudget111111111111111111111111111111";
const ATA_PROGRAM = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
const PUMP_PROGRAM = "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P";
const PUMPSWAP_PROGRAM = "pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA";
const BLOOD_AMM_PROGRAM = "PLafnwrJGwLXdytfQE37dTrVnjRii9gbGUkt88ioFqm";
const RAYDIUM_V4_PROGRAM = "675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8";
const METEORA_DLMM_PROGRAM = "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo";
const JUPITER_V6_PROGRAM = "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4";
const MEMO_V2_PROGRAM = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";

const WSOL_MINT = "So11111111111111111111111111111111111111112";
const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const MINT_A = "SNKYX2Lf3g146FMDXri48Cqi9cWi3SStbno74Ndpump";
const MINT_B = "BjdvnudrRnjvpiBEoG3uevey841WArmYy35rry3opump";
const MINT_C = "CzLSujWBLFsSjncfkh59rUFqvafWcY5tzedWJSuypump";
const MINT_D = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";

const ATA_1 = "8uKzq9nHjHtuvGxMTRybhtrx9pqs4nXxpFyLhwDhduuK";
const ATA_2 = "6dM4TqWyJxktx7z8p8c2R9j4N7kL3sB5vW1qX8yC2fP9";
const ATA_3 = "4rN8vB2mK6wX9pL3sT7cF1hD5gJ8qY4zA2eU6xM9nW3k";
const ATA_4 = "2kP5mN8qR3tW7yB4cK6jH1fD9sA2gP5eU3zM8xC4vN7b";
const ATA_5 = "3hJ7dG5sL9pV2mN4cX6zB8rK1wQ7eA2mX9pL2vQ8rN5t";
const ATA_6 = "9qT8yF1hJ3dG5sL9pV2mN4cX6zB8rK1wQ7eA2mX9pL2v";

function makeBase58Address(seed: number): string {
  let value = seed + 1;
  let prefix = "";
  while (value > 0) {
    prefix = BASE58_ALPHABET[value % BASE58_ALPHABET.length] + prefix;
    value = Math.floor(value / BASE58_ALPHABET.length);
  }
  return (prefix + "1".repeat(44)).slice(0, 44);
}

interface MockStorage extends Storage {
  readonly store: Map<string, string>;
}

function createMockStorage(options?: {
  throwOnGet?: boolean;
  throwOnSet?: boolean;
}): MockStorage {
  const store = new Map<string, string>();
  return {
    store,
    get length(): number {
      return store.size;
    },
    clear(): void {
      store.clear();
    },
    getItem(key: string): string | null {
      if (options?.throwOnGet) throw new Error("Storage read blocked");
      return store.has(key) ? store.get(key)! : null;
    },
    key(index: number): string | null {
      return [...store.keys()][index] ?? null;
    },
    removeItem(key: string): void {
      store.delete(key);
    },
    setItem(key: string, value: string): void {
      if (options?.throwOnSet) throw new Error("QuotaExceededError");
      store.set(key, String(value));
    },
  };
}

function withSsrEnv(fn: () => void): void {
  const prevWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const prevStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  try {
    Object.defineProperty(globalThis, "window", {
      value: undefined,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, "localStorage", {
      value: undefined,
      configurable: true,
      writable: true,
    });
    fn();
  } finally {
    if (prevWindow) {
      Object.defineProperty(globalThis, "window", prevWindow);
    } else {
      delete (globalThis as Record<string, unknown>).window;
    }
    if (prevStorage) {
      Object.defineProperty(globalThis, "localStorage", prevStorage);
    } else {
      delete (globalThis as Record<string, unknown>).localStorage;
    }
  }
}

interface DispatchedEventRecord {
  type: string;
  detail: unknown;
}

function withMockBrowserEnv(
  fn: (ctx: { storage: MockStorage; events: DispatchedEventRecord[] }) => void,
  storageOptions?: { throwOnGet?: boolean; throwOnSet?: boolean },
): void {
  const prevWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const prevStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const storage = createMockStorage(storageOptions);
  const events: DispatchedEventRecord[] = [];

  const mockWindow = {
    localStorage: storage,
    dispatchEvent(event: Event): boolean {
      const detail = "detail" in event ? (event as CustomEvent).detail : undefined;
      events.push({ type: event.type, detail });
      return true;
    },
  };

  try {
    Object.defineProperty(globalThis, "window", {
      value: mockWindow,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, "localStorage", {
      value: storage,
      configurable: true,
      writable: true,
    });
    fn({ storage, events });
  } finally {
    if (prevWindow) {
      Object.defineProperty(globalThis, "window", prevWindow);
    } else {
      delete (globalThis as Record<string, unknown>).window;
    }
    if (prevStorage) {
      Object.defineProperty(globalThis, "localStorage", prevStorage);
    } else {
      delete (globalThis as Record<string, unknown>).localStorage;
    }
  }
}

function makeLogsFrame(overrides?: {
  signature?: unknown;
  err?: unknown;
  logs?: unknown;
  slot?: unknown;
  method?: unknown;
  omitContext?: boolean;
}): Record<string, unknown> {
  const result: Record<string, unknown> = {
    value: {
      signature: overrides && "signature" in overrides ? overrides.signature : SIG_A,
      err: overrides && "err" in overrides ? overrides.err : null,
      logs: overrides && "logs" in overrides ? overrides.logs : [],
    },
  };
  if (!overrides?.omitContext) {
    result.context = {
      slot: overrides && "slot" in overrides ? overrides.slot : 345_678_901,
    };
  } else if (overrides && "slot" in overrides) {
    result.slot = overrides.slot;
  }

  return {
    jsonrpc: "2.0",
    method: overrides && "method" in overrides ? overrides.method : "logsNotification",
    params: {
      result,
      subscription: 42,
    },
  };
}

function makePosition(overrides: Partial<ExplorerAddressPosition> & { mint: string }): ExplorerAddressPosition {
  return {
    symbol: "TKN",
    name: "Token",
    amount: 1000,
    worthUsd: 100,
    boughtUsd: 80,
    soldUsd: 0,
    pnlUsd: 20,
    buys: 1,
    sells: 0,
    early: false,
    firstSlot: 345_000_000,
    received: 0,
    ...overrides,
  };
}

// ============================================================================
// 1. wallet-tracker.ts persistence, validation & SSR safety
// ============================================================================

test("wallet-tracker is SSR-safe when window and localStorage are undefined", () => {
  withSsrEnv(() => {
    assert.deepEqual(loadTrackedWallets(), []);
    assert.equal(isWalletTracked(WALLET_A), false);
    assert.equal(
      isWalletTracked(WALLET_A, [{ address: WALLET_A, label: "Whale", addedAt: 100 }]),
      true,
    );

    assert.doesNotThrow(() => {
      saveTrackedWallets([{ address: WALLET_A, label: "Whale", addedAt: 100 }]);
    });

    const added = addTrackedWallet(WALLET_A, "SSR Wallet");
    assert.equal(added.ok, true);
    assert.equal(added.wallets.length, 1);
    assert.equal(added.wallets[0]?.address, WALLET_A);
    assert.equal(added.wallets[0]?.label, "SSR Wallet");

    assert.deepEqual(renameTrackedWallet(WALLET_A, "Renamed"), []);
    assert.deepEqual(removeTrackedWallet(WALLET_A), []);
    assert.doesNotThrow(() => openWalletXRay(WALLET_A));
  });
});

test("isValidSolanaAddress enforces strict 32-44 character Base58 format", () => {
  assert.equal(isValidSolanaAddress(WALLET_A), true);
  assert.equal(isValidSolanaAddress(SYSTEM_PROGRAM), true);
  assert.equal(isValidSolanaAddress("1".repeat(32)), true);
  assert.equal(isValidSolanaAddress("z".repeat(44)), true);

  assert.equal(isValidSolanaAddress(""), false);
  assert.equal(isValidSolanaAddress("1".repeat(31)), false);
  assert.equal(isValidSolanaAddress("1".repeat(45)), false);
  assert.equal(isValidSolanaAddress(` ${WALLET_A}`), false);
  assert.equal(isValidSolanaAddress(`${WALLET_A} `), false);
  // Disallowed Base58 characters: 0, O, I, l
  assert.equal(isValidSolanaAddress("0" + "1".repeat(31)), false);
  assert.equal(isValidSolanaAddress("O" + "1".repeat(31)), false);
  assert.equal(isValidSolanaAddress("I" + "1".repeat(31)), false);
  assert.equal(isValidSolanaAddress("l" + "1".repeat(31)), false);
  assert.equal(isValidSolanaAddress("0x1234567890abcdef1234567890abcdef12345678"), false);
});

test("addTrackedWallet validates addresses, trims labels to 24 chars, rejects duplicates, and enforces 25-wallet cap", () => {
  withMockBrowserEnv(({ storage, events }) => {
    // Reject invalid address without mutating storage or emitting events
    const invalid = addTrackedWallet("not-a-solana-address", "Bad");
    assert.equal(invalid.ok, false);
    assert.equal(invalid.wallets.length, 0);
    assert.match(invalid.reason ?? "", /valid solana/i);
    assert.equal(storage.getItem(TRACKED_WALLETS_STORAGE_KEY), null);
    assert.equal(events.length, 0);

    // Add valid wallet with whitespace around address, control chars, and >24 char label
    const overlongLabel = "  \u0000Alpha\u200b Whale Desk #1234567890 Extra  ";
    const first = addTrackedWallet(`  ${WALLET_A}  `, overlongLabel);
    assert.equal(first.ok, true);
    assert.equal(first.wallets.length, 1);
    assert.equal(first.wallets[0]?.address, WALLET_A);
    assert.equal(first.wallets[0]?.label, "Alpha Whale Desk #123456");
    assert.equal(first.wallets[0]?.label.length, 24);
    assert.equal(events.at(-1)?.type, WALLET_TRACKER_CHANGE_EVENT);

    // Reject duplicate address cleanly without overwriting existing label
    const dup = addTrackedWallet(WALLET_A, "Duplicate Attempt");
    assert.equal(dup.ok, false);
    assert.match(dup.reason ?? "", /already tracked/i);
    assert.equal(dup.wallets.length, 1);
    assert.equal(dup.wallets[0]?.label, "Alpha Whale Desk #123456");

    // Blank label falls back to short address format (first4…last4)
    const second = addTrackedWallet(WALLET_B, "   \u200b  ");
    assert.equal(second.ok, true);
    assert.equal(second.wallets.length, 2);
    assert.equal(second.wallets[0]?.address, WALLET_B);
    assert.equal(second.wallets[0]?.label, `${WALLET_B.slice(0, 4)}…${WALLET_B.slice(-4)}`);

    // Fill up to MAX_TRACKED_WALLETS (25)
    assert.equal(MAX_TRACKED_WALLETS, 25);
    for (let i = 2; i < MAX_TRACKED_WALLETS; i++) {
      const res = addTrackedWallet(makeBase58Address(i), `Desk ${i}`);
      assert.equal(res.ok, true, `Expected wallet #${i + 1} to succeed`);
      assert.equal(res.wallets.length, i + 1);
    }

    assert.equal(loadTrackedWallets().length, MAX_TRACKED_WALLETS);

    // 26th wallet must be rejected cleanly with cap message
    const overflow = addTrackedWallet(makeBase58Address(999), "Overflow");
    assert.equal(overflow.ok, false);
    assert.equal(overflow.wallets.length, MAX_TRACKED_WALLETS);
    assert.match(overflow.reason ?? "", /25/);
    assert.equal(isWalletTracked(makeBase58Address(999)), false);
  });
});

test("renameTrackedWallet, removeTrackedWallet, isWalletTracked, and openWalletXRay behave accurately", () => {
  withMockBrowserEnv(({ events }) => {
    addTrackedWallet(WALLET_A, "Smart Money");
    addTrackedWallet(WALLET_B, "Dev Sniper");

    assert.equal(isWalletTracked(WALLET_A), true);
    assert.equal(isWalletTracked(`  ${WALLET_B}  `), true);
    assert.equal(isWalletTracked(WALLET_C), false);
    assert.equal(isWalletTracked("   "), false);

    // Rename trims and caps at 24 characters
    const renamed = renameTrackedWallet(WALLET_A, "  123456789012345678901234567890  ");
    assert.equal(
      renamed.find((w) => w.address === WALLET_A)?.label,
      "123456789012345678901234",
    );
    assert.equal(
      loadTrackedWallets().find((w) => w.address === WALLET_A)?.label,
      "123456789012345678901234",
    );

    // Renaming to blank restores short address fallback
    const resetLabel = renameTrackedWallet(WALLET_A, "   ");
    assert.equal(
      resetLabel.find((w) => w.address === WALLET_A)?.label,
      `${WALLET_A.slice(0, 4)}…${WALLET_A.slice(-4)}`,
    );

    // Renaming an untracked or empty address is a no-op
    const eventCountBeforeNoop = events.length;
    assert.equal(renameTrackedWallet(WALLET_C, "Ghost").length, 2);
    assert.equal(renameTrackedWallet("", "Empty").length, 2);
    assert.equal(events.length, eventCountBeforeNoop);

    // Remove tracked wallet persists updated list
    const afterRemove = removeTrackedWallet(WALLET_A);
    assert.equal(afterRemove.length, 1);
    assert.equal(afterRemove[0]?.address, WALLET_B);
    assert.equal(isWalletTracked(WALLET_A), false);
    assert.equal(isWalletTracked(WALLET_B), true);

    // Removing an already-absent wallet does not emit a redundant change event
    const eventCountAfterRemove = events.length;
    assert.equal(removeTrackedWallet(WALLET_A).length, 1);
    assert.equal(events.length, eventCountAfterRemove);

    // openWalletXRay dispatches event only for valid Solana addresses
    openWalletXRay(` ${WALLET_C} `);
    assert.equal(events.at(-1)?.type, WALLET_XRAY_OPEN_EVENT);
    assert.deepEqual(events.at(-1)?.detail, { address: WALLET_C });

    const countBeforeInvalidOpen = events.length;
    openWalletXRay("invalid-wallet");
    assert.equal(events.length, countBeforeInvalidOpen);
  });
});

test("loadTrackedWallets recovers gracefully from corrupt localStorage JSON, invalid entries, duplicates, and storage errors", () => {
  withMockBrowserEnv(({ storage }) => {
    // Malformed JSON
    storage.setItem(TRACKED_WALLETS_STORAGE_KEY, "{not-valid-json");
    assert.deepEqual(loadTrackedWallets(), []);

    // Valid JSON but wrong top-level shape
    storage.setItem(TRACKED_WALLETS_STORAGE_KEY, JSON.stringify({ address: WALLET_A }));
    assert.deepEqual(loadTrackedWallets(), []);

    storage.setItem(TRACKED_WALLETS_STORAGE_KEY, "null");
    assert.deepEqual(loadTrackedWallets(), []);

    // Mixed valid, invalid, duplicate, and >25 entries are sanitized cleanly
    const noisyEntries: unknown[] = [
      null,
      42,
      "bare-string",
      { address: "invalid-address", label: "Drop me", addedAt: 100 },
      { address: ` ${WALLET_A} `, label: "  Primary\u0007 Desk 12345678901234567890  ", addedAt: 1_700_000_000.9 },
      { address: WALLET_A, label: "Duplicate", addedAt: 1_700_000_005 },
      { address: WALLET_B, label: "", addedAt: -50 },
      ...Array.from({ length: 30 }, (_, idx) => ({
        address: makeBase58Address(idx + 50),
        label: `Extra ${idx}`,
        addedAt: 1_700_000_100 + idx,
      })),
    ];

    storage.setItem(TRACKED_WALLETS_STORAGE_KEY, JSON.stringify(noisyEntries));
    const recovered = loadTrackedWallets();
    assert.equal(recovered.length, MAX_TRACKED_WALLETS);
    assert.deepEqual(recovered[0], {
      address: WALLET_A,
      label: "Primary Desk 12345678901",
      addedAt: 1_700_000_000,
    });
    assert.deepEqual(recovered[1], {
      address: WALLET_B,
      label: `${WALLET_B.slice(0, 4)}…${WALLET_B.slice(-4)}`,
      addedAt: 0,
    });
  });

  // Throwing storage read/write never throws to callers
  withMockBrowserEnv(
    () => {
      assert.deepEqual(loadTrackedWallets(), []);
      assert.doesNotThrow(() => {
        saveTrackedWallets([{ address: WALLET_A, label: "Safe", addedAt: 1 }]);
      });
    },
    { throwOnGet: true, throwOnSet: true },
  );
});

// ============================================================================
// 2. Live Geyser logsNotification classifier (classifyLogsNotification)
// ============================================================================

test("classifyLogsNotification classifies Pump.fun and PumpSwap logs as pump with highest priority", () => {
  const wallet: TrackedWallet = { address: WALLET_A, label: "Trenches", addedAt: 1_700_000_000 };

  const pumpFunEvent = classifyLogsNotification(
    wallet,
    makeLogsFrame({
      signature: SIG_A,
      slot: 345_678_910,
      logs: [
        `Program ${COMPUTE_BUDGET_PROGRAM} invoke [1]`,
        `Program ${COMPUTE_BUDGET_PROGRAM} success`,
        `Program ${PUMP_PROGRAM} invoke [1]`,
        "Program log: Instruction: Buy",
        `Program ${PUMP_PROGRAM} success`,
      ],
    }),
    1_750_000_000_123.8,
  );

  assert.deepEqual(pumpFunEvent, {
    id: `${WALLET_A}:${SIG_A}`,
    wallet: WALLET_A,
    label: "Trenches",
    signature: SIG_A,
    slot: 345_678_910,
    action: "pump",
    actionLabel: "Pump.fun",
    ok: true,
    timestamp: 1_750_000_000_123,
  });

  // PumpSwap and multi-program route containing both Jupiter + Pump.fun still classify as "pump"
  const pumpSwapEvent = classifyLogsNotification(
    wallet,
    makeLogsFrame({
      signature: SIG_B,
      slot: 345_678_911,
      logs: [
        `Program ${JUPITER_V6_PROGRAM} invoke [1]`,
        `Program ${PUMPSWAP_PROGRAM} invoke [2]`,
        `Program ${PUMPSWAP_PROGRAM} success`,
        `Program ${JUPITER_V6_PROGRAM} success`,
      ],
    }),
    1_750_000_000_500,
  );
  assert.equal(pumpSwapEvent?.action, "pump");
  assert.equal(pumpSwapEvent?.actionLabel, "Pump.fun");
  assert.equal(pumpSwapEvent?.ok, true);
});

test("classifyLogsNotification classifies Raydium, Meteora, Jupiter, and Blood AMM logs as swap", () => {
  const wallet: TrackedWallet = { address: WALLET_B, label: "MM Bot", addedAt: 1_700_000_000 };
  const swapPrograms = [
    ["Raydium AMM v4", RAYDIUM_V4_PROGRAM],
    ["Meteora DLMM", METEORA_DLMM_PROGRAM],
    ["Jupiter v6", JUPITER_V6_PROGRAM],
    ["Blood AMM", BLOOD_AMM_PROGRAM],
  ] as const;

  for (const [name, programId] of swapPrograms) {
    const event = classifyLogsNotification(
      wallet,
      makeLogsFrame({
        signature: SIG_A,
        slot: 345_679_000,
        logs: [
          `Program ${COMPUTE_BUDGET_PROGRAM} invoke [1]`,
          `Program ${programId} invoke [1]`,
          "Program log: Instruction: Swap",
          `Program ${SPL_TOKEN_PROGRAM} invoke [2]`,
          "Program log: Instruction: Transfer",
          `Program ${SPL_TOKEN_PROGRAM} success`,
          `Program ${programId} success`,
        ],
      }),
      1_750_000_001_000,
    );
    assert.ok(event, `Expected ${name} frame to classify`);
    assert.equal(event.action, "swap", `Expected ${name} to classify as swap`);
    assert.equal(event.actionLabel, "DEX Swap");
    assert.equal(event.ok, true);
  }
});

test("classifyLogsNotification classifies SPL Token, Token-2022, and System transfers as transfer", () => {
  const wallet: TrackedWallet = { address: WALLET_C, label: "Treasury", addedAt: 1_700_000_000 };

  // Pure System Program transfer with Compute Budget helper
  const solTransfer = classifyLogsNotification(
    wallet,
    makeLogsFrame({
      signature: SIG_A,
      slot: 345_680_001,
      logs: [
        `Program ${COMPUTE_BUDGET_PROGRAM} invoke [1]`,
        `Program ${COMPUTE_BUDGET_PROGRAM} success`,
        `Program ${SYSTEM_PROGRAM} invoke [1]`,
        `Program ${SYSTEM_PROGRAM} success`,
      ],
    }),
    1_750_000_002_000,
  );
  assert.equal(solTransfer?.action, "transfer");
  assert.equal(solTransfer?.actionLabel, "Transfer");

  // SPL Token TransferChecked with ATA creation helper
  const splTransfer = classifyLogsNotification(
    wallet,
    makeLogsFrame({
      signature: SIG_B,
      slot: 345_680_002,
      logs: [
        `Program ${ATA_PROGRAM} invoke [1]`,
        `Program ${ATA_PROGRAM} success`,
        `Program ${SPL_TOKEN_PROGRAM} invoke [1]`,
        "Program log: Instruction: TransferChecked",
        `Program ${SPL_TOKEN_PROGRAM} success`,
      ],
    }),
    1_750_000_002_500,
  );
  assert.equal(splTransfer?.action, "transfer");
  assert.equal(splTransfer?.actionLabel, "Transfer");

  // Token-2022 transfer
  const token22Transfer = classifyLogsNotification(
    wallet,
    makeLogsFrame({
      signature: SIG_C,
      slot: 345_680_003,
      logs: [
        `Program ${TOKEN_2022_PROGRAM} invoke [1]`,
        "Program log: Instruction: Transfer",
        `Program ${TOKEN_2022_PROGRAM} success`,
      ],
    }),
    1_750_000_003_000,
  );
  assert.equal(token22Transfer?.action, "transfer");
  assert.equal(token22Transfer?.actionLabel, "Transfer");
});

test("classifyLogsNotification classifies generic/non-transfer logs as tx, tracks failed err, and drops malformed frames", () => {
  const wallet: TrackedWallet = { address: WALLET_D, label: "", addedAt: 1_700_000_000 };

  // Generic Memo program with non-null error object -> action: "tx", ok: false
  const failedGeneric = classifyLogsNotification(
    wallet,
    makeLogsFrame({
      signature: SIG_A,
      slot: 345_681_000,
      err: { InstructionError: [0, { Custom: 6001 }] },
      logs: [
        `Program ${MEMO_V2_PROGRAM} invoke [1]`,
        "Program log: Memo (len 12): \"hello blood\"",
        `Program ${MEMO_V2_PROGRAM} failed: custom program error: 0x1771`,
      ],
    }),
    1_750_000_004_000,
  );
  assert.ok(failedGeneric);
  assert.equal(failedGeneric.action, "tx");
  assert.equal(failedGeneric.actionLabel, "On-chain tx");
  assert.equal(failedGeneric.ok, false);
  assert.equal(failedGeneric.label, `${WALLET_D.slice(0, 4)}…${WALLET_D.slice(-4)}`);

  // Non-transfer SPL Token instruction (Approve / Burn) should not be misclassified as transfer
  const burnEvent = classifyLogsNotification(
    wallet,
    makeLogsFrame({
      signature: SIG_B,
      slot: 345_681_001,
      omitContext: true,
      err: "InsufficientFunds",
      logs: [
        `Program ${SPL_TOKEN_PROGRAM} invoke [1]`,
        "Program log: Instruction: Burn",
        `Program ${SPL_TOKEN_PROGRAM} failed`,
      ],
    }),
    1_750_000_004_500,
  );
  assert.ok(burnEvent);
  assert.equal(burnEvent.action, "tx");
  assert.equal(burnEvent.ok, false);
  assert.equal(burnEvent.slot, 345_681_001);

  // Malformed and unrelated WebSocket frames return null safely
  const invalidFrames: unknown[] = [
    null,
    undefined,
    "logsNotification",
    42,
    [],
    { jsonrpc: "2.0", id: 1, result: 99 },
    makeLogsFrame({ method: "accountNotification" }),
    makeLogsFrame({ method: "slotNotification" }),
    { jsonrpc: "2.0", method: "logsNotification", params: null },
    { jsonrpc: "2.0", method: "logsNotification", params: { result: null } },
    { jsonrpc: "2.0", method: "logsNotification", params: { result: { value: null } } },
    makeLogsFrame({ signature: "" }),
    makeLogsFrame({ signature: "short" }),
    makeLogsFrame({ signature: "has space inside signature" }),
    makeLogsFrame({ signature: "a".repeat(129) }),
  ];

  for (const frame of invalidFrames) {
    assert.equal(classifyLogsNotification(wallet, frame, 1_750_000_005_000), null);
  }
});

// ============================================================================
// 3. 0-RPC NVMe Explorer parsers (explorer-read.ts)
// ============================================================================

test("parseStateAddressAccount parses sure NVMe accounts, flags stale/unsure responses, and handles closed null accounts", () => {
  // Valid fresh sure NVMe account with space fallback from dataBase64 ("AAAA" -> 3 bytes, "AA==" -> 1 byte)
  const fresh = parseStateAddressAccount({
    slot: 345_700_000,
    known: true,
    sure: true,
    stale: false,
    changedSlot: 345_699_990,
    account: {
      lamports: 12_345_678_900,
      owner: SYSTEM_PROGRAM,
      executable: false,
      dataBase64: "AQIDBA==", // 4 raw bytes
    },
  });
  assert.deepEqual(fresh, {
    slot: 345_700_000,
    known: true,
    sure: true,
    stale: false,
    changedSlot: 345_699_990,
    account: {
      lamports: 12_345_678_900,
      owner: SYSTEM_PROGRAM,
      ownerName: "System Program",
      executable: false,
      dataLen: 4,
    },
    solBalance: 12.3456789,
  });

  // Explicit `space` overrides dataBase64 length calculation and preserves executable flag
  const programAcc = parseStateAddressAccount({
    slot: 345_700_001,
    known: true,
    sure: true,
    stale: false,
    account: {
      lamports: 1_141_440,
      owner: "BPFLoaderUpgradeab1e11111111111111111111111",
      executable: true,
      space: 36,
      dataBase64: "",
    },
  });
  assert.equal(programAcc?.account?.ownerName, "BPF Upgradeable Loader");
  assert.equal(programAcc?.account?.executable, true);
  assert.equal(programAcc?.account?.dataLen, 36);

  // Stale NVMe response is flagged stale: true (not eligible for 0-RPC authoritative hit)
  const staleAcc = parseStateAddressAccount({
    slot: 345_700_002,
    known: true,
    sure: true,
    stale: true,
    account: {
      lamports: 5_000_000_000,
      owner: SYSTEM_PROGRAM,
      executable: false,
      space: 0,
    },
  });
  assert.ok(staleAcc);
  assert.equal(staleAcc.stale, true);
  assert.equal(staleAcc.known && staleAcc.sure && !staleAcc.stale, false);

  const staleNull = parseStateAddressAccount({
    slot: 345_700_002,
    known: true,
    sure: true,
    stale: true,
    account: null,
  });
  assert.ok(staleNull);
  assert.equal(staleNull.stale, true);
  assert.equal(staleNull.account, null);
  assert.equal(staleNull.solBalance, null);

  // Unsure NVMe response is flagged sure: false and null account yields solBalance: null
  const unsureAcc = parseStateAddressAccount({
    slot: 345_700_003,
    known: false,
    sure: false,
    stale: false,
    account: null,
  });
  assert.ok(unsureAcc);
  assert.equal(unsureAcc.sure, false);
  assert.equal(unsureAcc.account, null);
  assert.equal(unsureAcc.solBalance, null);

  // Truncated account payload forces sure: false and strips account
  const truncated = parseStateAddressAccount({
    slot: 345_700_004,
    known: true,
    sure: true,
    stale: false,
    account: {
      lamports: 5_000_000_000,
      owner: SYSTEM_PROGRAM,
      truncated: true,
    },
  });
  assert.deepEqual(truncated, {
    slot: 345_700_004,
    known: true,
    sure: false,
    stale: false,
    changedSlot: null,
    account: null,
    solBalance: null,
  });

  // Known-null closed/unfunded account in a fresh sure snapshot resolves cleanly to 0 SOL
  const closedKnownNull = parseStateAddressAccount({
    slot: 345_700_005,
    known: true,
    sure: true,
    stale: false,
    changed_slot: 345_699_500,
    account: null,
  });
  assert.deepEqual(closedKnownNull, {
    slot: 345_700_005,
    known: true,
    sure: true,
    stale: false,
    changedSlot: 345_699_500,
    account: null,
    solBalance: 0,
  });

  // Malformed account sub-object downgrades to sure: false instead of throwing
  const badAccountSub = parseStateAddressAccount({
    slot: 345_700_006,
    known: true,
    sure: true,
    stale: false,
    account: { lamports: -10, owner: "bad-owner" },
  });
  assert.equal(badAccountSub?.sure, false);
  assert.equal(badAccountSub?.account, null);
  assert.equal(badAccountSub?.solBalance, null);

  // Malformed top-level payloads return null
  assert.equal(parseStateAddressAccount(null), null);
  assert.equal(parseStateAddressAccount([]), null);
  assert.equal(parseStateAddressAccount("invalid"), null);
  assert.equal(parseStateAddressAccount({ slot: 100, known: true }), null);
  assert.equal(parseStateAddressAccount({ slot: 100, sure: true }), null);
});

test("parseStateAddressTokens parses SPL & Token-2022 entries, enriches SVM positions, formats exact uiAmountString, filters zeros, and sorts properly", () => {
  const positions: ExplorerAddressPosition[] = [
    makePosition({
      mint: MINT_A,
      symbol: "BLOOD",
      name: "Blood Coin",
      amount: 1000,
      worthUsd: 2500, // implied priceUsd = 2.5
    }),
    makePosition({
      mint: MINT_B,
      symbol: "SNKY",
      name: "Sneaky Pump",
      amount: 2_000_000,
      worthUsd: 400, // implied priceUsd = 0.0002
    }),
  ];

  const parsed = parseStateAddressTokens(
    {
      slot: 345_710_000,
      complete: true,
      tokens: [
        // 1. Unpriced unknown Token-2022 with smaller uiAmount (should sort last)
        {
          pubkey: ATA_1,
          mint: MINT_C,
          amount: "5000000",
          decimals: 6,
          program: TOKEN_2022_PROGRAM,
        },
        // 2. Zero-balance empty ATA (filtered out, increments emptyCount)
        {
          pubkey: ATA_2,
          mint: MINT_D,
          amount: "0",
          decimals: 5,
          program: SPL_TOKEN_PROGRAM,
        },
        // 3. Another zero-balance ATA with padded zeros (filtered out, increments emptyCount)
        {
          pubkey: ATA_6,
          mint: MINT_A,
          amount: "00000",
          decimals: 6,
          program: "spl-token",
        },
        // 4. Known SVM position on Token-2022 ("token-2022" label), exact fractional uiAmountString
        //    amountRaw = 123450000 with 6 decimals -> "123.45", valueUsd = 123.45 * 2.5 = 308.625
        {
          pubkey: ATA_3,
          mint: MINT_A,
          amount: "00123450000",
          decimals: 6,
          program: "token-2022",
        },
        // Duplicate pubkey should be ignored cleanly
        {
          pubkey: ATA_3,
          mint: MINT_A,
          amount: "999999999",
          decimals: 6,
          program: "token-2022",
        },
        // 5. WSOL enriched from KNOWN_NVME_MINTS + solPrice ($200), omitted decimals falls back to 9
        //    2.5 WSOL * $200 = $500 (highest valueUsd -> sorts #1)
        {
          pubkey: ATA_4,
          mint: WSOL_MINT,
          amount: "2500000000",
          program: SPL_TOKEN_PROGRAM,
        },
        // 6. Known SVM position with lower valueUsd: 500_000.000001 * 0.0002 = $100.0000002 -> rounds to 100
        {
          pubkey: ATA_5,
          mint: MINT_B,
          amount: "500000000001",
          decimals: 6,
          program: "spl-token",
        },
        // 7. Unpriced USDC (no position, not WSOL) with larger uiAmount (1000) than MINT_C (5)
        {
          pubkey: makeBase58Address(400),
          mint: USDC_MINT,
          amount: "1000000000",
          program: SPL_TOKEN_PROGRAM,
        },
        // Malformed entries safely skipped
        null,
        { pubkey: "bad", mint: MINT_C, amount: "100", decimals: 6 },
        { pubkey: makeBase58Address(401), mint: MINT_C, amount: "-50", decimals: 6 },
      ],
    },
    positions,
    200,
  );

  assert.ok(parsed);
  assert.equal(parsed.slot, 345_710_000);
  assert.equal(parsed.complete, true);
  assert.equal(parsed.emptyCount, 2);
  assert.equal(parsed.tokens.length, 5);

  // Order: valueUsd desc (WSOL $500 -> MINT_A $308.625 -> MINT_B $100), then unpriced uiAmount desc (USDC 1000 -> MINT_C 5)
  assert.deepEqual(
    parsed.tokens.map((t) => t.mint),
    [WSOL_MINT, MINT_A, MINT_B, USDC_MINT, MINT_C],
  );

  // #1 WSOL
  assert.equal(parsed.tokens[0]?.symbol, "WSOL");
  assert.equal(parsed.tokens[0]?.name, "Wrapped SOL");
  assert.equal(parsed.tokens[0]?.decimals, 9);
  assert.equal(parsed.tokens[0]?.uiAmountString, "2.5");
  assert.equal(parsed.tokens[0]?.uiAmount, 2.5);
  assert.equal(parsed.tokens[0]?.priceUsd, 200);
  assert.equal(parsed.tokens[0]?.valueUsd, 500);
  assert.equal(parsed.tokens[0]?.program, "spl-token");

  // #2 BLOOD (SVM enriched + Token-2022 + exact uiAmountString stripping leading/trailing zeros)
  assert.equal(parsed.tokens[1]?.symbol, "BLOOD");
  assert.equal(parsed.tokens[1]?.name, "Blood Coin");
  assert.equal(parsed.tokens[1]?.amountRaw, "123450000");
  assert.equal(parsed.tokens[1]?.uiAmountString, "123.45");
  assert.equal(parsed.tokens[1]?.uiAmount, 123.45);
  assert.equal(parsed.tokens[1]?.priceUsd, 2.5);
  assert.equal(parsed.tokens[1]?.valueUsd, 308.625);
  assert.equal(parsed.tokens[1]?.program, "token-2022");

  // #3 SNKY (exact sub-unit fractional digit preservation)
  assert.equal(parsed.tokens[2]?.symbol, "SNKY");
  assert.equal(parsed.tokens[2]?.name, "Sneaky Pump");
  assert.equal(parsed.tokens[2]?.uiAmountString, "500000.000001");
  assert.equal(parsed.tokens[2]?.priceUsd, 0.0002);
  assert.equal(parsed.tokens[2]?.valueUsd, 100);

  // #4 USDC (known NVMe mint metadata & default 6 decimals, unpriced -> valueUsd: null)
  assert.equal(parsed.tokens[3]?.symbol, "USDC");
  assert.equal(parsed.tokens[3]?.name, "USD Coin");
  assert.equal(parsed.tokens[3]?.decimals, 6);
  assert.equal(parsed.tokens[3]?.uiAmountString, "1000");
  assert.equal(parsed.tokens[3]?.valueUsd, null);

  // #5 Unknown Token-2022 by program pubkey
  assert.equal(parsed.tokens[4]?.program, "token-2022");
  assert.equal(parsed.tokens[4]?.symbol, null);
  assert.equal(parsed.tokens[4]?.name, null);
  assert.equal(parsed.tokens[4]?.uiAmountString, "5");
  assert.equal(parsed.tokens[4]?.valueUsd, null);

  // Exact uint64 formatting for sub-1 amounts and decimals = 0
  const precisionCheck = parseStateAddressTokens({
    slot: 100,
    complete: false,
    tokens: [
      { pubkey: ATA_1, mint: MINT_C, amount: "1", decimals: 9, program: SPL_TOKEN_PROGRAM },
      { pubkey: ATA_2, mint: MINT_D, amount: "18446744073709551615", decimals: 0, program: "spl-token-2022" },
    ],
  });
  assert.ok(precisionCheck);
  assert.equal(precisionCheck.complete, false);
  assert.equal(precisionCheck.tokens[0]?.uiAmountString, "18446744073709551615");
  assert.equal(precisionCheck.tokens[0]?.program, "token-2022");
  assert.equal(precisionCheck.tokens[1]?.uiAmountString, "0.000000001");

  // Malformed payloads return null
  assert.equal(parseStateAddressTokens(null), null);
  assert.equal(parseStateAddressTokens([]), null);
  assert.equal(parseStateAddressTokens({ slot: 100 }), null);
});

test("a token list that was refused is not one without tokens", () => {
  assert.equal(parseStateAddressTokens({ slot: 100, complete: false, total: null, tokens: [] }), null);
  assert.deepEqual(parseStateAddressTokens({ slot: 100, complete: true, total: 0, tokens: [] })?.tokens, []);
  const row = { pubkey: WALLET_A, mint: WALLET_C, amount: "5", decimals: 0, program: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA" };
  // One that was cut shows what is there, and none of it may be all that was looked at.
  assert.deepEqual([1, 0].map((n) => parseStateAddressTokens({ slot: 100, complete: false, total: 4_312, tokens: [{ ...row, amount: String(n) }] })?.tokens.length), [1, undefined]);
});

test("parseStateAddressSignatures parses NVMe signature entries, preserves 3-state status/execVerified/ok/err, deduplicates, and rejects malformed items", () => {
  const parsed = parseStateAddressSignatures({
    slot: 345_720_000,
    complete: true,
    indexedSince: 340_000_000,
    signatures: [
      // Verified confirmed signature with Unix seconds blockTime
      {
        signature: SIG_A,
        slot: 345_719_999,
        blockTime: 1_750_000_100,
        err: null,
        execVerified: true,
        memo: null,
        confirmationStatus: "confirmed",
      },
      // Duplicate signature should be skipped
      {
        signature: SIG_A,
        slot: 345_719_999,
        blockTime: 1_750_000_100,
        err: null,
        execVerified: true,
      },
      // Verified failed signature with structured object err & millisecond blockTime (normalized to Unix seconds)
      {
        sig: SIG_B,
        slot: 345_719_950,
        block_time: 1_750_000_050_000,
        err: { InstructionError: [2, "InsufficientFunds"] },
        execVerified: true,
      },
      // Unverified signature (missing execVerified) must remain unknown (ok: null)
      {
        signature: SIG_C,
        slot: 345_719_900,
        blockTime: 0,
        err: null,
      },
      // Malformed entries that must be rejected safely
      null,
      "not-an-object",
      { signature: "bad-sig", slot: 345_719_800, blockTime: 1_750_000_000, err: null },
      { signature: SIG_A.slice(0, 40), slot: 345_719_800, blockTime: 1_750_000_000, err: null },
      { signature: "2".repeat(88), slot: -5, blockTime: 1_750_000_000, err: null },
      { signature: "3".repeat(88), slot: "not-a-slot", blockTime: 1_750_000_000, err: null },
    ],
  });

  assert.deepEqual(parsed, {
    slot: 345_720_000,
    complete: true,
    indexedSince: 340_000_000,
    signatures: [
      {
        signature: SIG_A,
        slot: 345_719_999,
        blockTime: 1_750_000_100,
        ok: true,
        status: "ok",
        execVerified: true,
        err: null,
      },
      {
        signature: SIG_B,
        slot: 345_719_950,
        blockTime: 1_750_000_050,
        ok: false,
        status: "failed",
        execVerified: true,
        err: '{"InstructionError":[2,"InsufficientFunds"]}',
      },
      {
        signature: SIG_C,
        slot: 345_719_900,
        blockTime: null,
        ok: null,
        status: "unknown",
        execVerified: false,
        err: null,
      },
    ],
  });

  // Malformed top-level payloads return null
  assert.equal(parseStateAddressSignatures(null), null);
  assert.equal(parseStateAddressSignatures([]), null);
  assert.equal(parseStateAddressSignatures({ slot: 100 }), null);
  assert.equal(parseStateAddressSignatures({ slot: 100, signatures: "not-an-array" }), null);
});
