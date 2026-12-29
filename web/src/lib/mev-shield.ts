// Pure MEV Shield (Jito) configuration, tip math, tip-account selection, and localStorage sync.
// Kept free of `"use client"`, `server-only`, React, and `@/` path aliases so Node unit tests (`node --test`) import it directly.

import { JITO_TIP_ACCOUNTS } from "./jito.ts";

export const MEV_SHIELD_STORAGE_KEY = "blood.mevShield.v1";
export const MEV_SHIELD_CHANGE_EVENT = "blood:mev-shield-change";

export const JITO_TIP_PRESETS: readonly number[] = Object.freeze([0.0005, 0.001, 0.005, 0.01]);
export const DEFAULT_JITO_TIP_SOL = 0.001;
export const MIN_JITO_TIP_SOL = 0.0001;
export const MAX_JITO_TIP_SOL = 0.25;

export interface MevShieldConfig {
  enabled: boolean;
  tipSol: number;
  dryRun: boolean;
}

export const DEFAULT_MEV_SHIELD_CONFIG: Readonly<MevShieldConfig> = Object.freeze({
  enabled: false,
  tipSol: DEFAULT_JITO_TIP_SOL,
  dryRun: true,
});

const LAMPORTS_PER_SOL = 1_000_000_000;
const TIP_PRECISION_SCALE = 1_000_000;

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

function normalizeConfig(
  raw: unknown,
  fallback: Readonly<MevShieldConfig> = DEFAULT_MEV_SHIELD_CONFIG,
): MevShieldConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      enabled: fallback.enabled,
      tipSol: clampJitoTipSol(fallback.tipSol),
      dryRun: fallback.dryRun,
    };
  }

  const obj = raw as Record<string, unknown>;
  const enabled = typeof obj.enabled === "boolean" ? obj.enabled : fallback.enabled;
  const tipSol =
    typeof obj.tipSol === "number" ? clampJitoTipSol(obj.tipSol) : clampJitoTipSol(fallback.tipSol);
  const dryRun = typeof obj.dryRun === "boolean" ? obj.dryRun : fallback.dryRun;

  return { enabled, tipSol, dryRun };
}

/** Clamps a Jito tip in SOL to `[MIN_JITO_TIP_SOL, MAX_JITO_TIP_SOL]` rounded to 6 decimals. */
export function clampJitoTipSol(value: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return DEFAULT_JITO_TIP_SOL;
  }
  const clamped = Math.min(MAX_JITO_TIP_SOL, Math.max(MIN_JITO_TIP_SOL, value));
  return Math.round(clamped * TIP_PRECISION_SCALE) / TIP_PRECISION_SCALE;
}

/** Converts a Jito tip in SOL to an integer lamport amount after clamping. */
export function solToTipLamports(tipSol: number): number {
  return Math.round(clampJitoTipSol(tipSol) * LAMPORTS_PER_SOL);
}

/** Picks one of the official mainnet Jito Block Engine tip accounts (deterministic when a finite seed is supplied). */
export function pickJitoTipAccount(seed?: number): string {
  const index =
    typeof seed === "number" && Number.isFinite(seed)
      ? Math.abs(Math.floor(seed)) % JITO_TIP_ACCOUNTS.length
      : Math.floor(Math.random() * JITO_TIP_ACCOUNTS.length);
  return JITO_TIP_ACCOUNTS[index];
}

/** Formats a Jito tip in SOL as a clean compact decimal string without trailing zeros or scientific notation. */
export function formatTipSol(tipSol: number): string {
  const normalized = clampJitoTipSol(tipSol);
  return normalized
    .toFixed(6)
    .replace(/(\.\d*?[1-9])0+$/, "$1")
    .replace(/\.0+$/, "");
}

/** Loads the persisted MEV Shield config safely (SSR-safe and resilient against corrupt JSON or blocked storage). */
export function loadMevShieldConfig(): MevShieldConfig {
  const storage = getStorage();
  if (!storage) return { ...DEFAULT_MEV_SHIELD_CONFIG };
  try {
    const raw = storage.getItem(MEV_SHIELD_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_MEV_SHIELD_CONFIG };
    const parsed: unknown = JSON.parse(raw);
    return normalizeConfig(parsed, DEFAULT_MEV_SHIELD_CONFIG);
  } catch {
    return { ...DEFAULT_MEV_SHIELD_CONFIG };
  }
}

/** Merges partial MEV Shield settings into the current config, persists to localStorage, and notifies listeners. */
export function saveMevShieldConfig(next: Partial<MevShieldConfig>): MevShieldConfig {
  const current = loadMevShieldConfig();
  const merged = normalizeConfig(next, current);
  const storage = getStorage();
  if (storage) {
    try {
      storage.setItem(MEV_SHIELD_STORAGE_KEY, JSON.stringify(merged));
    } catch {
      // Ignore storage quota or private-mode write errors.
    }
  }
  dispatchWindowEvent(MEV_SHIELD_CHANGE_EVENT, { config: merged });
  return merged;
}
