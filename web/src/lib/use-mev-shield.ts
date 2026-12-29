"use client";

import { useEffect } from "react";
import {
  clampJitoTipSol,
  DEFAULT_MEV_SHIELD_CONFIG,
  loadMevShieldConfig,
  MEV_SHIELD_CHANGE_EVENT,
  MEV_SHIELD_STORAGE_KEY,
  saveMevShieldConfig,
  solToTipLamports,
  type MevShieldConfig,
} from "./mev-shield";
import { createStore } from "./store";

export type { MevShieldConfig };

export interface UseMevShieldResult {
  config: MevShieldConfig;
  setEnabled: (enabled: boolean) => MevShieldConfig;
  toggleEnabled: () => MevShieldConfig;
  setTipSol: (tipSol: number) => MevShieldConfig;
  setDryRun: (dryRun: boolean) => MevShieldConfig;
  tipLamports: number;
}

const INITIAL_CONFIG: MevShieldConfig = { ...DEFAULT_MEV_SHIELD_CONFIG };
const mevShieldStore = createStore<MevShieldConfig>(INITIAL_CONFIG);

let activeReaders = 0;
let listenersAttached = false;

function configsEqual(a: MevShieldConfig, b: MevShieldConfig): boolean {
  return a.enabled === b.enabled && a.tipSol === b.tipSol && a.dryRun === b.dryRun;
}

function applyConfig(next: MevShieldConfig): void {
  const current = mevShieldStore.get();
  if (!configsEqual(current, next)) {
    mevShieldStore.set(next);
  }
}

function syncFromStorage(): void {
  applyConfig(loadMevShieldConfig());
}

function handleStorageEvent(event: StorageEvent): void {
  if (event.key !== MEV_SHIELD_STORAGE_KEY && event.key !== null) return;
  syncFromStorage();
}

function handleChangeEvent(event: Event): void {
  const detail = (event as CustomEvent<{ config?: unknown }>).detail;
  const candidate = detail?.config;
  if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
    const obj = candidate as Record<string, unknown>;
    if (
      typeof obj.enabled === "boolean" &&
      typeof obj.tipSol === "number" &&
      typeof obj.dryRun === "boolean"
    ) {
      applyConfig({
        enabled: obj.enabled,
        tipSol: clampJitoTipSol(obj.tipSol),
        dryRun: obj.dryRun,
      });
      return;
    }
  }
  syncFromStorage();
}

function attachWindowListeners(): void {
  if (listenersAttached || typeof window === "undefined") return;
  window.addEventListener("storage", handleStorageEvent);
  window.addEventListener(MEV_SHIELD_CHANGE_EVENT, handleChangeEvent);
  listenersAttached = true;
}

function detachWindowListeners(): void {
  if (!listenersAttached || typeof window === "undefined") return;
  window.removeEventListener("storage", handleStorageEvent);
  window.removeEventListener(MEV_SHIELD_CHANGE_EVENT, handleChangeEvent);
  listenersAttached = false;
}

function setEnabled(enabled: boolean): MevShieldConfig {
  const next = saveMevShieldConfig({ enabled: Boolean(enabled) });
  applyConfig(next);
  return next;
}

function toggleEnabled(): MevShieldConfig {
  const next = saveMevShieldConfig({ enabled: !mevShieldStore.get().enabled });
  applyConfig(next);
  return next;
}

function setTipSol(tipSol: number): MevShieldConfig {
  const next = saveMevShieldConfig({ tipSol });
  applyConfig(next);
  return next;
}

function setDryRun(dryRun: boolean): MevShieldConfig {
  const next = saveMevShieldConfig({ dryRun: Boolean(dryRun) });
  applyConfig(next);
  return next;
}

/**
 * Shared client hook for MEV Shield (Jito) + Pre-Flight Dry-Run preferences.
 * Initializes SSR-safely with `DEFAULT_MEV_SHIELD_CONFIG`, hydrates in `useEffect`,
 * and stays synchronized across mounted components and browser tabs.
 */
export function useMevShield(): UseMevShieldResult {
  const config = mevShieldStore.use();

  useEffect(() => {
    activeReaders += 1;
    attachWindowListeners();
    syncFromStorage();

    return () => {
      activeReaders = Math.max(0, activeReaders - 1);
      if (activeReaders === 0) {
        detachWindowListeners();
      }
    };
  }, []);

  return {
    config,
    setEnabled,
    toggleEnabled,
    setTipSol,
    setDryRun,
    tipLamports: solToTipLamports(config.tipSol),
  };
}
