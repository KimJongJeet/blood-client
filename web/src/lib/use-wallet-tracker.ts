"use client";

import { useCallback, useEffect } from "react";
import { BLOOD_DIRECT_RPC_URL } from "@/lib/blood-socket";
import { atNode } from "@/lib/door";
import { createStore } from "./store";
import {
  activityOf,
  addTrackedWallet,
  askLists,
  askTransactions,
  isWalletTracked,
  loadTrackedWallets,
  readBatch,
  readListed,
  removeTrackedWallet,
  renameTrackedWallet,
  TRACKED_WALLETS_STORAGE_KEY,
  WALLET_TRACKER_CHANGE_EVENT,
  type TrackedActionKind,
  type TrackedActivityEvent,
  type TrackedWallet,
  whatIsNew,
  withActivity,
  withOutcomes,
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

/** Our own RPC, asked by the browser itself. */
const RPC = atNode(BLOOD_DIRECT_RPC_URL);
/** Between two looks, and after one that got no answer. */
const LOOK_MS = 2_500;
const RETRY_MS = [5_000, 15_000] as const;
const ANSWER_MS = 10_000;
const TOAST_TTL_MS = 5_000;
const TEARDOWN_GRACE_MS = 250;

const trackerStore = createStore<WalletTrackerState>(INITIAL_STATE);

// One look at a time for the whole page, however many parts of it read the tracker.
let activeReaders = 0;
let listenersAttached = false;
let looking = false;
let lookTimer: ReturnType<typeof setTimeout> | null = null;
let teardownTimer: ReturnType<typeof setTimeout> | null = null;
let toastTimer: ReturnType<typeof setTimeout> | null = null;
/** Looks in a row that got no answer. */
let misses = 0;

const walletByAddress = new Map<string, TrackedWallet>();
/** Wallets that were looked at before, and what was in their lists. */
const looked = new Set<string>();
const seen = new Set<string>();

function clearLookTimer(): void {
  if (lookTimer !== null) {
    clearTimeout(lookTimer);
    lookTimer = null;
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

/** Nobody reads it, there is nothing to look at, or the tab lies behind another: then nothing is asked. */
const wanted = (): boolean => activeReaders > 0 && walletByAddress.size > 0 && document.visibilityState !== "hidden";

async function ask(calls: object[]): Promise<unknown[]> {
  // As plain text the browser does not have to ask for permission first.
  const answer = await fetch(RPC, { method: "POST", headers: { "content-type": "text/plain" }, body: JSON.stringify(calls), signal: AbortSignal.timeout(ANSWER_MS) });
  if (!answer.ok) throw new Error(`status ${answer.status}`);
  return readBatch(await answer.json(), calls.length);
}

async function look(): Promise<void> {
  clearLookTimer();
  if (looking || !wanted()) return;
  looking = true;
  try {
    const wallets = [...walletByAddress.values()];
    const lists = (await ask(askLists(wallets))).map(readListed);
    if (lists.every((list) => list === null)) throw new Error("no answer");
    const found = whatIsNew(wallets, lists, looked, seen);
    const transactions = found.length ? await ask(askTransactions(found.map(({ signature }) => signature))).catch(() => []) : [];
    // Somebody may have taken a wallet off the list meanwhile.
    const fresh = found.flatMap((one, i) => (walletByAddress.has(one.wallet.address) ? [{ activity: activityOf(one, transactions[i]), quiet: one.quiet }] : []));
    const news = fresh.filter(({ quiet }) => !quiet).map(({ activity }) => activity).sort((a, b) => b.slot - a.slot);
    trackerStore.set((current) => {
      const events = withOutcomes(current.events, wallets, lists);
      return {
        connected: true,
        events: fresh.length ? withActivity(events, fresh.map(({ activity }) => activity)) : events,
        unreadCount: current.unreadCount + news.length,
        latestToast: news[0] ?? current.latestToast,
      };
    });
    if (news.length) dismissLater(news[0].id);
    misses = 0;
  } catch {
    misses += 1;
    if (trackerStore.get().connected) trackerStore.set({ connected: false });
  } finally {
    looking = false;
  }
  if (!wanted()) return;
  // A wallet that was added meanwhile does not wait.
  const early = misses === 0 && [...walletByAddress.keys()].some((address) => !looked.has(address));
  lookTimer = setTimeout(() => void look(), early ? 0 : misses ? RETRY_MS[Math.min(misses, RETRY_MS.length) - 1] : LOOK_MS);
}

function dismissLater(id: string): void {
  clearToastTimer();
  toastTimer = setTimeout(() => {
    toastTimer = null;
    if (trackerStore.get().latestToast?.id === id) trackerStore.set({ latestToast: null });
  }, TOAST_TTL_MS);
}

function stopLooking(): void {
  clearLookTimer();
  misses = 0;
  if (trackerStore.get().connected) trackerStore.set({ connected: false });
}

function reconcile(): void {
  if (activeReaders <= 0 || walletByAddress.size === 0) stopLooking();
  else void look();
}

function applyWallets(nextWallets: TrackedWallet[]): void {
  walletByAddress.clear();
  for (const wallet of nextWallets) {
    walletByAddress.set(wallet.address, wallet);
  }
  // One that is taken off the list goes with all its lines. Added again, it starts anew.
  for (const address of looked) {
    if (walletByAddress.has(address)) continue;
    looked.delete(address);
    for (const key of seen) if (key.startsWith(`${address}:`)) seen.delete(key);
    trackerStore.set(({ events, latestToast }) => ({
      events: events.filter((event) => event.wallet !== address),
      latestToast: latestToast?.wallet === address ? null : latestToast,
    }));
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

  reconcile();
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

function handleVisibility(): void {
  if (document.visibilityState === "visible") void look();
}

function attachWindowListeners(): void {
  if (listenersAttached || typeof window === "undefined") return;
  window.addEventListener("storage", handleStorageEvent);
  window.addEventListener(WALLET_TRACKER_CHANGE_EVENT, handleTrackerChangeEvent);
  document.addEventListener("visibilitychange", handleVisibility);
  listenersAttached = true;
}

function detachWindowListeners(): void {
  if (!listenersAttached || typeof window === "undefined") return;
  window.removeEventListener("storage", handleStorageEvent);
  window.removeEventListener(WALLET_TRACKER_CHANGE_EVENT, handleTrackerChangeEvent);
  document.removeEventListener("visibilitychange", handleVisibility);
  listenersAttached = false;
}

function teardownAll(): void {
  detachWindowListeners();
  clearToastTimer();
  stopLooking();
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
 * What the tracked wallets do, for every part of the page that wants to know. Our RPC is asked every few seconds, in one
 * question for all of them, and only while there is a wallet on the list and the page is in front.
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
