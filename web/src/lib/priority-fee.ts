"use client";

import { useEffect } from "react";
import {
  type BloodStateSnapshot,
  getBloodStateSnapshot,
  isBloodSocketOpen,
  subscribeBloodState,
} from "./blood-socket.ts";
import {
  clampPriorityFee,
  DEFAULT_COMPUTE_UNITS,
  DEFAULT_PRIORITY_FEE_UL,
  DEFAULT_PRIORITY_TIER,
  formatFeeCompact,
  formatFeeSol,
  MAX_PRIORITY_FEE_UL,
  microLamportsToSol,
  MIN_PRIORITY_FEE_UL,
  parsePriorityFeeOracle,
  parseStoredPriorityFeeTier,
  PRIORITY_FEE_KEY,
  PRIORITY_FEE_TIER_RULES,
  PRIORITY_FEE_TIERS,
  type PriorityFeeOracle,
  type PriorityFeeTier,
  resolveAllTierMicroLamports,
  resolveTierMicroLamports,
  sanitizePriorityTier,
} from "./priority-fee-read.ts";
import { createStore } from "./store.ts";

export {
  clampPriorityFee,
  DEFAULT_COMPUTE_UNITS,
  DEFAULT_PRIORITY_FEE_UL,
  DEFAULT_PRIORITY_TIER,
  formatFeeCompact,
  formatFeeSol,
  MAX_PRIORITY_FEE_UL,
  microLamportsToSol,
  MIN_PRIORITY_FEE_UL,
  parsePriorityFeeOracle,
  parseStoredPriorityFeeTier,
  PRIORITY_FEE_KEY,
  PRIORITY_FEE_TIER_RULES,
  PRIORITY_FEE_TIERS,
  type PriorityFeeOracle,
  type PriorityFeeTier,
  resolveAllTierMicroLamports,
  resolveTierMicroLamports,
  sanitizePriorityTier,
};

// Shared singleton client store for Blood SVM's 0-RPC Priority Fee Oracle.
// Consumes live pushed fees from the singleton `BloodSocket` when connected (pausing redundant
// 4s `/api/fees` HTTP polling while WS pushes are fresh) and falls back automatically to `/api/fees`.

const POLL_INTERVAL_MS = 4_000;
const WS_FEES_FRESH_MS = 10_000;
const FETCH_TIMEOUT_MS = 8_000;

export interface PriorityFeeState {
  tier: PriorityFeeTier;
  microLamports: number;
  solPer200kCu: number;
  compact: string;
  resolved: Record<PriorityFeeTier, number>;
  oracle: PriorityFeeOracle | null;
  live: boolean;
  source: "blood-svm" | "rpc-fallback" | null;
  slot: number;
  updatedAt: number | null;
  loading: boolean;
  setTier: (tier: PriorityFeeTier) => void;
}

function buildState(
  tier: PriorityFeeTier,
  oracle: PriorityFeeOracle | null,
  updatedAt: number | null,
  loading: boolean,
): PriorityFeeState {
  const safeTier = sanitizePriorityTier(tier);
  const resolved = resolveAllTierMicroLamports(oracle);
  const microLamports = resolved[safeTier];
  return {
    tier: safeTier,
    microLamports,
    solPer200kCu: microLamportsToSol(microLamports, DEFAULT_COMPUTE_UNITS),
    compact: formatFeeCompact(microLamports),
    resolved,
    oracle,
    live: oracle !== null,
    source: oracle ? oracle.source : null,
    slot: oracle ? oracle.slot : 0,
    updatedAt,
    loading,
    setTier: setPriorityFeeTier,
  };
}

const initialState: PriorityFeeState = buildState(DEFAULT_PRIORITY_TIER, null, null, false);
const feeStore = createStore<PriorityFeeState>(initialState);

let hydrated = false;
let readers = 0;
let pollTimer: ReturnType<typeof setInterval> | undefined;
let inFlight = false;
let lastFetchedAt = 0;
let lastWsFeesAt = 0;
let listenersAttached = false;
let unsubBloodSocket: (() => void) | null = null;

/** Applies pushed fee oracle data from a `BloodSocket` snapshot into the shared store. */
export function ingestBloodSocketPriorityFees(snap: BloodStateSnapshot): boolean {
  if (!snap.fees) return false;
  const candidate =
    snap.slot !== null && snap.fees.slot === undefined
      ? { ...snap.fees, slot: snap.slot }
      : snap.fees;
  const parsed = parsePriorityFeeOracle(candidate);
  if (!parsed) return false;
  const now = snap.feesUpdatedAt ?? snap.updatedAt ?? Date.now();
  lastWsFeesAt = now;
  lastFetchedAt = now;
  const latest = feeStore.get();
  feeStore.set(buildState(latest.tier, parsed, now, false));
  return true;
}

/** True while `BloodSocket` is connected and has pushed fresh fees within the last 10 seconds. */
export function isPriorityFeeWsFresh(now = Date.now()): boolean {
  return isBloodSocketOpen() && lastWsFeesAt > 0 && now - lastWsFeesAt < WS_FEES_FRESH_MS;
}

function readStoredTier(): PriorityFeeTier {
  if (typeof window === "undefined") return DEFAULT_PRIORITY_TIER;
  try {
    return parseStoredPriorityFeeTier(window.localStorage.getItem(PRIORITY_FEE_KEY));
  } catch {
    return DEFAULT_PRIORITY_TIER;
  }
}

function persistTier(tier: PriorityFeeTier): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(PRIORITY_FEE_KEY, tier);
  } catch {
    // Ignore private-mode or storage quota errors.
  }
}

function applyTier(tier: PriorityFeeTier, persist: boolean): void {
  const safeTier = sanitizePriorityTier(tier);
  hydrated = true;
  if (persist) persistTier(safeTier);
  const current = feeStore.get();
  if (current.tier === safeTier) return;
  feeStore.set(buildState(safeTier, current.oracle, current.updatedAt, current.loading));
}

/** Updates the active priority fee tier and persists it to `localStorage` (`blood.priorityFee.v1`). */
export function setPriorityFeeTier(tier: PriorityFeeTier): void {
  applyTier(tier, true);
}

/** Fetches the latest live fee oracle snapshot from `/api/fees`. Never throws. */
export async function refreshPriorityFees(): Promise<PriorityFeeOracle | null> {
  if (typeof fetch === "undefined" || inFlight) return feeStore.get().oracle;
  inFlight = true;
  const current = feeStore.get();
  if (!current.live && !current.loading) {
    feeStore.set({ loading: true });
  }
  try {
    const response = await fetch("/api/fees", {
      cache: "no-store",
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!response.ok) {
      if (feeStore.get().loading) feeStore.set({ loading: false });
      return feeStore.get().oracle;
    }
    const body: unknown = await response.json().catch(() => null);
    const parsed = parsePriorityFeeOracle(body);
    if (!parsed) {
      if (feeStore.get().loading) feeStore.set({ loading: false });
      return feeStore.get().oracle;
    }
    const now = Date.now();
    lastFetchedAt = now;
    const latest = feeStore.get();
    feeStore.set(buildState(latest.tier, parsed, now, false));
    return parsed;
  } catch {
    if (feeStore.get().loading) feeStore.set({ loading: false });
    return feeStore.get().oracle;
  } finally {
    inFlight = false;
  }
}

function handleVisibilityChange(): void {
  if (typeof document === "undefined" || document.hidden || readers <= 0) return;
  if (isPriorityFeeWsFresh()) return;
  if (Date.now() - lastFetchedAt >= POLL_INTERVAL_MS || !feeStore.get().live) {
    void refreshPriorityFees();
  }
}

function handleStorageEvent(event: StorageEvent): void {
  if (event.key !== PRIORITY_FEE_KEY) return;
  applyTier(parseStoredPriorityFeeTier(event.newValue), false);
}

function startPolling(): void {
  if (typeof window === "undefined") return;
  if (!listenersAttached) {
    document.addEventListener("visibilitychange", handleVisibilityChange);
    window.addEventListener("storage", handleStorageEvent);
    listenersAttached = true;
  }
  if (!unsubBloodSocket) {
    unsubBloodSocket = subscribeBloodState((snap) => {
      ingestBloodSocketPriorityFees(snap);
    });
    ingestBloodSocketPriorityFees(getBloodStateSnapshot());
  }
  if (
    !document.hidden &&
    !isPriorityFeeWsFresh() &&
    (Date.now() - lastFetchedAt >= POLL_INTERVAL_MS || !feeStore.get().live)
  ) {
    void refreshPriorityFees();
  }
  pollTimer ??= setInterval(() => {
    if (typeof document !== "undefined" && document.hidden) return;
    if (isPriorityFeeWsFresh()) return;
    void refreshPriorityFees();
  }, POLL_INTERVAL_MS);
}

function stopPolling(): void {
  if (pollTimer !== undefined) {
    clearInterval(pollTimer);
    pollTimer = undefined;
  }
  if (unsubBloodSocket) {
    unsubBloodSocket();
    unsubBloodSocket = null;
  }
  if (listenersAttached && typeof window !== "undefined") {
    document.removeEventListener("visibilitychange", handleVisibilityChange);
    window.removeEventListener("storage", handleStorageEvent);
    listenersAttached = false;
  }
}

/**
 * React hook subscribing to the shared Blood SVM priority fee oracle store.
 * SSR-safe: hydrates persisted tier from `localStorage` after mount and polls `/api/fees` every 4s while visible.
 */
export function usePriorityFees(): PriorityFeeState {
  const state = feeStore.use();

  useEffect(() => {
    if (!hydrated) {
      hydrated = true;
      const stored = readStoredTier();
      if (stored !== feeStore.get().tier) {
        const cur = feeStore.get();
        feeStore.set(buildState(stored, cur.oracle, cur.updatedAt, cur.loading));
      }
    }
    readers++;
    startPolling();
    return () => {
      readers = Math.max(0, readers - 1);
      if (readers === 0) stopPolling();
    };
  }, []);

  return state;
}

/**
 * Returns the active clamped priority fee in microLamports/CU for swap execution.
 * Reads persisted tier from `localStorage` if called before any React consumer hydrates.
 */
export function getActivePriorityFeeMicroLamports(): number {
  const state = feeStore.get();
  const tier = hydrated ? state.tier : readStoredTier();
  return clampPriorityFee(resolveTierMicroLamports(tier, state.oracle), DEFAULT_PRIORITY_FEE_UL);
}

/** Alias used by swap execution (`carry.ts`) to resolve the active live/persisted priority fee. */
export const resolveLivePriorityFeeMicroLamports = getActivePriorityFeeMicroLamports;
