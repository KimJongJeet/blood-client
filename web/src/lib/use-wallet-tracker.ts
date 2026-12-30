"use client";

import { useCallback, useEffect } from "react";
import { atNode } from "@/lib/door";
import { DEFAULT_WS_URL } from "@/lib/stream-read";
import { createStore } from "./store";
import {
  addTrackedWallet,
  classifyLogsNotification,
  isWalletTracked,
  loadTrackedWallets,
  MAX_TRACKED_EVENTS,
  removeTrackedWallet,
  renameTrackedWallet,
  TRACKED_WALLETS_STORAGE_KEY,
  WALLET_TRACKER_CHANGE_EVENT,
  type TrackedActionKind,
  type TrackedActivityEvent,
  type TrackedWallet,
} from "./wallet-tracker";

export type { TrackedActionKind, TrackedActivityEvent, TrackedWallet };

export interface UseWalletTrackerResult {
  wallets: TrackedWallet[];
  events: TrackedActivityEvent[];
  unreadCount: number;
  latestToast: TrackedActivityEvent | null;
  connected: boolean;
  track: (address: string, label?: string) => { ok: boolean; wallets: TrackedWallet[]; reason?: string };
  untrack: (address: string) => TrackedWallet[];
  rename: (address: string, label: string) => TrackedWallet[];
  isTracked: (address: string) => boolean;
  clearUnread: () => void;
  dismissToast: () => void;
}

interface WalletTrackerState {
  wallets: TrackedWallet[];
  events: TrackedActivityEvent[];
  unreadCount: number;
  latestToast: TrackedActivityEvent | null;
  connected: boolean;
}

const INITIAL_STATE: WalletTrackerState = {
  wallets: [],
  events: [],
  unreadCount: 0,
  latestToast: null,
  connected: false,
};

const RECONNECT_BASE_MS = 1_000;
const RECONNECT_MAX_MS = 15_000;
const TOAST_TTL_MS = 5_000;
const TEARDOWN_GRACE_MS = 250;
const MAX_SEEN_EVENT_KEYS = 600;

const trackerStore = createStore<WalletTrackerState>(INITIAL_STATE);

// Module-level singleton WebSocket state shared by all `useWalletTracker()` consumers.
let activeReaders = 0;
let listenersAttached = false;
let activeSocket: WebSocket | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let teardownTimer: ReturnType<typeof setTimeout> | null = null;
let toastTimer: ReturnType<typeof setTimeout> | null = null;
let reconnectAttempt = 0;
let nextRpcId = 1;

const walletByAddress = new Map<string, TrackedWallet>();
const rpcIdToAddress = new Map<number, string>();
const subIdToAddress = new Map<number, string>();
const addressToSubId = new Map<string, number>();
const pendingSubAddresses = new Set<string>();
const seenEventKeys = new Set<string>();

function clearReconnectTimer(): void {
  if (reconnectTimer !== null) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

function clearTeardownTimer(): void {
  if (teardownTimer !== null) {
    clearTimeout(teardownTimer);
    teardownTimer = null;
  }
}

function clearToastTimer(): void {
  if (toastTimer !== null) {
    clearTimeout(toastTimer);
    toastTimer = null;
  }
}

function resetSubscriptionMaps(): void {
  rpcIdToAddress.clear();
  subIdToAddress.clear();
  addressToSubId.clear();
  pendingSubAddresses.clear();
}

function walletsEqual(a: readonly TrackedWallet[], b: readonly TrackedWallet[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (
      a[i].address !== b[i].address ||
      a[i].label !== b[i].label ||
      a[i].addedAt !== b[i].addedAt
    ) {
      return false;
    }
  }
  return true;
}

function sendLogsSubscribe(ws: WebSocket, address: string): void {
  if (ws.readyState !== WebSocket.OPEN) return;
  const rpcId = nextRpcId++;
  rpcIdToAddress.set(rpcId, address);
  pendingSubAddresses.add(address);
  try {
    ws.send(
      JSON.stringify({
        jsonrpc: "2.0",
        id: rpcId,
        method: "logsSubscribe",
        params: [{ mentions: [address] }, { commitment: "confirmed" }],
      }),
    );
  } catch {
    rpcIdToAddress.delete(rpcId);
    pendingSubAddresses.delete(address);
  }
}

function sendLogsUnsubscribe(ws: WebSocket, subId: number): void {
  if (ws.readyState !== WebSocket.OPEN) return;
  try {
    ws.send(
      JSON.stringify({
        jsonrpc: "2.0",
        id: nextRpcId++,
        method: "logsUnsubscribe",
        params: [subId],
      }),
    );
  } catch {
    // Socket may already be closing.
  }
}

function closeSocketImmediately(): void {
  clearReconnectTimer();
  reconnectAttempt = 0;

  const ws = activeSocket;
  activeSocket = null;

  if (ws) {
    if (ws.readyState === WebSocket.OPEN) {
      for (const subId of subIdToAddress.keys()) {
        sendLogsUnsubscribe(ws, subId);
      }
    }
    ws.onopen = null;
    ws.onmessage = null;
    ws.onerror = null;
    ws.onclose = null;
    try {
      ws.close();
    } catch {
      // Ignore close errors on already-closed sockets.
    }
  }

  resetSubscriptionMaps();
  if (trackerStore.get().connected) {
    trackerStore.set({ connected: false });
  }
}

function syncSubscriptions(): void {
  const ws = activeSocket;
  if (!ws || ws.readyState !== WebSocket.OPEN) return;

  // Unsubscribe removed wallets first.
  for (const [address, subId] of [...addressToSubId.entries()]) {
    if (!walletByAddress.has(address)) {
      addressToSubId.delete(address);
      subIdToAddress.delete(subId);
      sendLogsUnsubscribe(ws, subId);
    }
  }

  // Subscribe newly tracked wallets that are not yet active or pending.
  for (const address of walletByAddress.keys()) {
    if (!addressToSubId.has(address) && !pendingSubAddresses.has(address)) {
      sendLogsSubscribe(ws, address);
    }
  }
}

function ingestActivity(activity: TrackedActivityEvent): void {
  const dedupKey = `${activity.wallet}:${activity.signature}`;
  if (seenEventKeys.has(dedupKey)) return;

  seenEventKeys.add(dedupKey);
  while (seenEventKeys.size > MAX_SEEN_EVENT_KEYS) {
    const oldest = seenEventKeys.values().next().value;
    if (oldest === undefined) break;
    seenEventKeys.delete(oldest);
  }

  clearToastTimer();
  trackerStore.set((current) => ({
    events: [activity, ...current.events].slice(0, MAX_TRACKED_EVENTS),
    unreadCount: current.unreadCount + 1,
    latestToast: activity,
  }));

  toastTimer = setTimeout(() => {
    toastTimer = null;
    const latest = trackerStore.get().latestToast;
    if (latest && latest.id === activity.id) {
      trackerStore.set({ latestToast: null });
    }
  }, TOAST_TTL_MS);
}

function handleSocketMessage(ws: WebSocket, rawData: unknown): void {
  if (ws !== activeSocket || typeof rawData !== "string") return;

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawData);
  } catch {
    return;
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
  const msg = parsed as Record<string, unknown>;

  // Handle JSON-RPC subscription acknowledgement: { jsonrpc: "2.0", id, result: subId }
  if (typeof msg.id === "number" && Number.isFinite(msg.id)) {
    const rpcId = Math.floor(msg.id);
    const pendingAddress = rpcIdToAddress.get(rpcId);
    if (pendingAddress !== undefined) {
      rpcIdToAddress.delete(rpcId);
      pendingSubAddresses.delete(pendingAddress);

      if (typeof msg.result === "number" && Number.isFinite(msg.result)) {
        const subId = Math.floor(msg.result);
        if (!walletByAddress.has(pendingAddress)) {
          // Wallet was removed while the subscribe RPC was in flight.
          sendLogsUnsubscribe(ws, subId);
          return;
        }
        const existingSubId = addressToSubId.get(pendingAddress);
        if (existingSubId !== undefined && existingSubId !== subId) {
          subIdToAddress.delete(existingSubId);
          sendLogsUnsubscribe(ws, existingSubId);
        }
        addressToSubId.set(pendingAddress, subId);
        subIdToAddress.set(subId, pendingAddress);
      }
    }
    return;
  }

  // Handle Solana Geyser `logsNotification` push frame.
  if (msg.method !== "logsNotification") return;
  const params = msg.params;
  if (!params || typeof params !== "object" || Array.isArray(params)) return;
  const rawSubId = (params as Record<string, unknown>).subscription;
  if (typeof rawSubId !== "number" || !Number.isFinite(rawSubId)) return;

  const subId = Math.floor(rawSubId);
  const address = subIdToAddress.get(subId);
  if (!address) return;

  const wallet = walletByAddress.get(address);
  if (!wallet) return;

  const activity = classifyLogsNotification(wallet, msg);
  if (activity) {
    ingestActivity(activity);
  }
}

function scheduleReconnect(): void {
  if (activeReaders <= 0 || walletByAddress.size === 0) return;
  if (reconnectTimer !== null) return;

  const delay = Math.min(RECONNECT_BASE_MS * 2 ** reconnectAttempt, RECONNECT_MAX_MS);
  reconnectAttempt += 1;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    reconcileConnection();
  }, delay);
}

function openSharedSocket(): void {
  if (typeof window === "undefined" || typeof WebSocket === "undefined") return;
  if (activeReaders <= 0 || walletByAddress.size === 0) return;
  if (activeSocket) return;

  clearReconnectTimer();

  let ws: WebSocket;
  try {
    ws = new WebSocket(atNode(DEFAULT_WS_URL));
  } catch {
    scheduleReconnect();
    return;
  }

  activeSocket = ws;

  ws.onopen = () => {
    if (ws !== activeSocket) return;
    if (activeReaders <= 0 || walletByAddress.size === 0) {
      closeSocketImmediately();
      return;
    }
    reconnectAttempt = 0;
    resetSubscriptionMaps();
    trackerStore.set({ connected: true });
    syncSubscriptions();
  };

  ws.onmessage = (event) => {
    handleSocketMessage(ws, event.data);
  };

  ws.onerror = () => {
    if (ws !== activeSocket) return;
    if (trackerStore.get().connected) {
      trackerStore.set({ connected: false });
    }
  };

  ws.onclose = () => {
    if (ws !== activeSocket) return;
    activeSocket = null;
    resetSubscriptionMaps();
    if (trackerStore.get().connected) {
      trackerStore.set({ connected: false });
    }
    if (activeReaders > 0 && walletByAddress.size > 0) {
      scheduleReconnect();
    }
  };
}

function reconcileConnection(): void {
  if (walletByAddress.size === 0 || activeReaders <= 0) {
    closeSocketImmediately();
    return;
  }

  if (!activeSocket) {
    openSharedSocket();
    return;
  }

  if (activeSocket.readyState === WebSocket.OPEN) {
    syncSubscriptions();
  }
}

function applyWallets(nextWallets: TrackedWallet[]): void {
  walletByAddress.clear();
  for (const wallet of nextWallets) {
    walletByAddress.set(wallet.address, wallet);
  }

  const current = trackerStore.get();
  const changed = !walletsEqual(current.wallets, nextWallets);

  if (changed) {
    // Keep existing feed labels and active toast synchronized on wallet rename.
    let eventsChanged = false;
    const updatedEvents = current.events.map((event) => {
      const matched = walletByAddress.get(event.wallet);
      if (matched && matched.label !== event.label) {
        eventsChanged = true;
        return { ...event, label: matched.label };
      }
      return event;
    });

    let updatedToast = current.latestToast;
    if (updatedToast) {
      const matched = walletByAddress.get(updatedToast.wallet);
      if (matched && matched.label !== updatedToast.label) {
        updatedToast = { ...updatedToast, label: matched.label };
      }
    }

    trackerStore.set({
      wallets: nextWallets,
      ...(eventsChanged ? { events: updatedEvents } : {}),
      ...(updatedToast !== current.latestToast ? { latestToast: updatedToast } : {}),
    });
  }

  reconcileConnection();
}

function syncWalletsFromStorage(): void {
  applyWallets(loadTrackedWallets());
}

function handleStorageEvent(event: StorageEvent): void {
  if (event.key !== TRACKED_WALLETS_STORAGE_KEY && event.key !== null) return;
  syncWalletsFromStorage();
}

function handleTrackerChangeEvent(): void {
  syncWalletsFromStorage();
}

function attachWindowListeners(): void {
  if (listenersAttached || typeof window === "undefined") return;
  window.addEventListener("storage", handleStorageEvent);
  window.addEventListener(WALLET_TRACKER_CHANGE_EVENT, handleTrackerChangeEvent);
  listenersAttached = true;
}

function detachWindowListeners(): void {
  if (!listenersAttached || typeof window === "undefined") return;
  window.removeEventListener("storage", handleStorageEvent);
  window.removeEventListener(WALLET_TRACKER_CHANGE_EVENT, handleTrackerChangeEvent);
  listenersAttached = false;
}

function teardownAll(): void {
  detachWindowListeners();
  clearToastTimer();
  closeSocketImmediately();
}

function trackWallet(
  address: string,
  label?: string,
): { ok: boolean; wallets: TrackedWallet[]; reason?: string } {
  const result = addTrackedWallet(address, label);
  applyWallets(result.wallets);
  return result;
}

function untrackWallet(address: string): TrackedWallet[] {
  const wallets = removeTrackedWallet(address);
  applyWallets(wallets);
  return wallets;
}

function renameWallet(address: string, label: string): TrackedWallet[] {
  const wallets = renameTrackedWallet(address, label);
  applyWallets(wallets);
  return wallets;
}

function clearUnread(): void {
  if (trackerStore.get().unreadCount !== 0) {
    trackerStore.set({ unreadCount: 0 });
  }
}

function dismissToast(): void {
  clearToastTimer();
  if (trackerStore.get().latestToast !== null) {
    trackerStore.set({ latestToast: null });
  }
}

/**
 * Shared live Wallet Tracker hook backed by a single Geyser WebSocket connection (`DEFAULT_WS_URL`).
 * Opens the socket only while at least one wallet is tracked and closes it immediately when empty.
 */
export function useWalletTracker(): UseWalletTrackerResult {
  const state = trackerStore.use();

  useEffect(() => {
    clearTeardownTimer();
    activeReaders += 1;
    attachWindowListeners();
    syncWalletsFromStorage();

    return () => {
      activeReaders = Math.max(0, activeReaders - 1);
      if (activeReaders === 0) {
        teardownTimer = setTimeout(() => {
          teardownTimer = null;
          if (activeReaders === 0) {
            teardownAll();
          }
        }, TEARDOWN_GRACE_MS);
      }
    };
  }, []);

  const isTracked = useCallback(
    (address: string) => isWalletTracked(address, state.wallets),
    [state.wallets],
  );

  return {
    wallets: state.wallets,
    events: state.events,
    unreadCount: state.unreadCount,
    latestToast: state.latestToast,
    connected: state.connected,
    track: trackWallet,
    untrack: untrackWallet,
    rename: renameWallet,
    isTracked,
    clearUnread,
    dismissToast,
  };
}
