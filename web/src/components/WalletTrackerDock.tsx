"use client";

import {
  ArrowUpRight,
  Check,
  PencilSimple,
  Plus,
  Scan,
  Trash,
  X,
} from "@phosphor-icons/react";
import { AnimatePresence, motion } from "motion/react";
import { usePathname } from "next/navigation";
import type React from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import { count, short } from "@/lib/format";
import { age } from "@/lib/money";
import {
  type TrackedActionKind,
  type TrackedActivityEvent,
  useWalletTracker,
} from "@/lib/use-wallet-tracker";
import {
  isValidSolanaAddress,
  MAX_TRACKED_WALLETS,
  openWalletXRay,
  WALLET_TRACKER_TOGGLE_EVENT,
} from "@/lib/wallet-tracker";
import { Way } from "./Way";

type DockTab = "feed" | "wallets";

function actionTone(action: TrackedActionKind, ok: boolean): string {
  if (!ok) return "text-down";
  switch (action) {
    case "pump":
      return "text-up";
    case "swap":
      return "text-[#60a5fa]";
    case "transfer":
      return "text-white/80";
    default:
      return "text-white/55";
  }
}

function formatEventAge(timestamp: number, now: number | null): string {
  if (now === null) return "-";
  const diffSec = Math.max(0, (now - timestamp) / 1000);
  if (diffSec < 2) return "now";
  return `${age(diffSec)} ago`;
}

/**
 * Live Wallet Tracker popover & transient toast layer powered by Blood Geyser WS (`logsSubscribe`).
 * Toggled cleanly from the top navigation bar via `WALLET_TRACKER_TOGGLE_EVENT` so no persistent
 * floating button ever collides with page content or mobile tables.
 */
export function WalletTrackerDock(): React.JSX.Element | null {
  const pathname = usePathname();
  const {
    wallets,
    events,
    unreadCount,
    latestToast,
    connected,
    track,
    untrack,
    rename,
    clearUnread,
    dismissToast,
  } = useWalletTracker();

  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<DockTab>("feed");
  const [now, setNow] = useState<number | null>(null);

  // Add-wallet form state.
  const [addressInput, setAddressInput] = useState("");
  const [labelInput, setLabelInput] = useState("");
  const [formError, setFormError] = useState<string | null>(null);

  // Inline wallet label editing state.
  const [editingAddress, setEditingAddress] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState("");

  const rootRef = useRef<HTMLDivElement>(null);

  // Keep relative ages fresh while the panel or toast is visible.
  useEffect(() => {
    if (!open && !latestToast) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 5_000);
    return () => clearInterval(timer);
  }, [open, latestToast]);

  // Clear unread counter whenever the user opens the panel or views Live Feed.
  useEffect(() => {
    if (open && unreadCount > 0) {
      clearUnread();
    }
  }, [open, unreadCount, clearUnread]);

  // Close panel on Escape or outside pointer click (ignoring the Header toggle trigger).
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        if (editingAddress) {
          setEditingAddress(null);
          return;
        }
        setOpen(false);
      }
    };
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Element | null;
      if (!target) return;
      if (target.closest?.('[data-tracker-trigger="true"]')) return;
      if (rootRef.current && !rootRef.current.contains(target)) {
        setOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("pointerdown", onPointerDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("pointerdown", onPointerDown);
    };
  }, [open, editingAddress]);

  const handleToggle = useCallback(() => {
    setOpen((prev) => {
      const next = !prev;
      if (next) {
        clearUnread();
        if (wallets.length === 0) {
          setTab("wallets");
        }
      }
      return next;
    });
  }, [clearUnread, wallets.length]);

  useEffect(() => {
    const onToggle = () => handleToggle();
    window.addEventListener(WALLET_TRACKER_TOGGLE_EVENT, onToggle);
    return () => window.removeEventListener(WALLET_TRACKER_TOGGLE_EVENT, onToggle);
  }, [handleToggle]);

  const handleAddWallet = useCallback(
    (event: React.FormEvent) => {
      event.preventDefault();
      const trimmed = addressInput.trim();
      if (!trimmed) {
        setFormError("Paste a Solana wallet address.");
        return;
      }
      if (!isValidSolanaAddress(trimmed)) {
        setFormError("Invalid Solana address (Base58, 32–44 chars).");
        return;
      }
      const res = track(trimmed, labelInput.trim() || undefined);
      if (!res.ok) {
        setFormError(res.reason ?? "Could not track wallet.");
        return;
      }
      setAddressInput("");
      setLabelInput("");
      setFormError(null);
    },
    [addressInput, labelInput, track],
  );

  const handleStartEdit = useCallback((address: string, currentLabel: string) => {
    setEditingAddress(address);
    setEditDraft(currentLabel);
  }, []);

  const handleCommitEdit = useCallback(
    (address: string) => {
      rename(address, editDraft);
      setEditingAddress(null);
      setEditDraft("");
    },
    [editDraft, rename],
  );

  const handleInspect = useCallback((address: string) => {
    openWalletXRay(address);
  }, []);

  // Avoid overlapping the sticky mobile quick-trade bar on `/screener/[mint]` below xl.
  const onMobileCoinPage = pathname !== null && pathname.startsWith("/screener/") && pathname.length > "/screener/".length;
  const toastBottomPosition = onMobileCoinPage ? "bottom-[76px] xl:bottom-4" : "bottom-4";

  const statusText =
    wallets.length === 0 ? "Idle" : connected ? "Live" : "Connecting";
  const statusTone =
    wallets.length === 0
      ? "text-white/40"
      : connected
        ? "text-up"
        : "text-[#fbbf24]";

  if (!open && !latestToast) return null;

  return (
    <>
      {/* Transient live activity toast (only mounted while a live WS alert is active) */}
      <AnimatePresence>
        {latestToast && !open && (
          <div
            className={`pointer-events-none fixed right-3 sm:right-4 ${toastBottomPosition} z-40 flex flex-col items-end`}
          >
            <LiveActivityToast
              key={latestToast.id}
              event={latestToast}
              onInspect={handleInspect}
              onDismiss={dismissToast}
            />
          </div>
        )}
      </AnimatePresence>

      {/* Expandable Tracker Panel anchored cleanly beneath the top Header */}
      <AnimatePresence>
        {open && (
          <div
            ref={rootRef}
            className="pointer-events-none fixed right-3 top-[68px] z-40 flex flex-col items-end sm:right-5"
          >
            <motion.section
              role="dialog"
              aria-label="Live Wallet Tracker"
              initial={{ opacity: 0, y: -8, scale: 0.98 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: -6, scale: 0.98 }}
              transition={{ duration: 0.16, ease: [0.16, 1, 0.3, 1] }}
              className="pointer-events-auto flex w-[360px] max-w-[calc(100vw-24px)] flex-col overflow-hidden rounded-[12px] border border-white/[0.1] bg-[#0a0a0a]/98 shadow-[0_24px_64px_rgba(0,0,0,0.85)] backdrop-blur-md"
            >
            {/* Panel Header */}
            <header className="flex items-center justify-between gap-3 border-b border-white/[0.08] bg-[#050505] px-3.5 py-2.5">
              <div className="flex min-w-0 items-baseline gap-2.5">
                <h2 className="truncate text-[13.5px] font-semibold tracking-[-0.015em] text-bone">
                  Wallet Tracker
                </h2>
                <span className={`font-mono text-[11px] font-medium tabular-nums ${statusTone}`}>
                  {statusText}
                </span>
              </div>
              <button
                type="button"
                onClick={() => setOpen(false)}
                aria-label="Close Wallet Tracker"
                className="grid size-7 shrink-0 place-items-center rounded-[6px] text-white/50 transition-colors hover:bg-white/[0.07] hover:text-white"
              >
                <X size={15} weight="bold" aria-hidden />
              </button>
            </header>

            {/* Tabs */}
            <div
              role="tablist"
              aria-label="Wallet Tracker views"
              className="grid grid-cols-2 border-b border-white/[0.08] bg-[#080809]"
            >
              <button
                type="button"
                role="tab"
                aria-selected={tab === "feed"}
                onClick={() => setTab("feed")}
                className={`relative flex h-9 items-center justify-center gap-1.5 text-[12.5px] font-semibold transition-colors ${
                  tab === "feed" ? "text-bone" : "text-white/50 hover:text-white/85"
                }`}
              >
                <span>Live Feed</span>
                {events.length > 0 && (
                  <span
                    className={`font-mono text-[11px] font-medium tabular-nums ${
                      tab === "feed" ? "text-accent" : "text-white/40"
                    }`}
                  >
                    {count(events.length)}
                  </span>
                )}
                {tab === "feed" && (
                  <span aria-hidden className="absolute inset-x-4 bottom-0 h-[2px] bg-[#dc2626]" />
                )}
              </button>

              <button
                type="button"
                role="tab"
                aria-selected={tab === "wallets"}
                onClick={() => setTab("wallets")}
                className={`relative flex h-9 items-center justify-center gap-1.5 text-[12.5px] font-semibold transition-colors ${
                  tab === "wallets" ? "text-bone" : "text-white/50 hover:text-white/85"
                }`}
              >
                <span>Wallets</span>
                {wallets.length > 0 && (
                  <span
                    className={`font-mono text-[11px] font-medium tabular-nums ${
                      tab === "wallets" ? "text-accent" : "text-white/40"
                    }`}
                  >
                    {count(wallets.length)}
                  </span>
                )}
                {tab === "wallets" && (
                  <span aria-hidden className="absolute inset-x-4 bottom-0 h-[2px] bg-[#dc2626]" />
                )}
              </button>
            </div>

            {/* Tab Panel Body */}
            <div role="tabpanel" className="min-h-0 flex-1 bg-[#050505]">
              {tab === "feed" ? (
                <div className="max-h-[340px] overflow-y-auto overscroll-contain [scrollbar-width:thin]">
                  {events.length === 0 ? (
                    <div className="px-4 py-8 text-center">
                      {wallets.length === 0 ? (
                        <>
                          <p className="text-[13px] font-medium text-bone">No wallets tracked yet</p>
                          <p className="mt-1 text-[12px] text-white/45">
                            Add a Solana wallet to stream real-time Geyser activity.
                          </p>
                          <button
                            type="button"
                            onClick={() => setTab("wallets")}
                            className="mt-3 inline-flex h-8 items-center gap-1.5 rounded-[7px] border border-[#dc2626]/60 bg-[#dc2626]/15 px-3 text-[12px] font-semibold text-white transition-colors hover:bg-[#dc2626]"
                          >
                            <Plus size={13} weight="bold" aria-hidden />
                            <span>Add Wallet</span>
                          </button>
                        </>
                      ) : (
                        <>
                          <p className="text-[13px] font-medium text-bone">
                            {connected ? "Listening live on Geyser WS" : "Connecting to Blood Geyser WS…"}
                          </p>
                          <p className="mt-1 font-mono text-[11.5px] tabular-nums text-white/45">
                            Watching {count(wallets.length)}{" "}
                            {wallets.length === 1 ? "wallet" : "wallets"} · waiting for confirmed logs
                          </p>
                        </>
                      )}
                    </div>
                  ) : (
                    <ul className="divide-y divide-white/[0.06]">
                      {events.map((ev) => (
                        <li
                          key={ev.id}
                          className="flex items-center justify-between gap-2.5 px-3.5 py-2.5 transition-colors hover:bg-white/[0.03]"
                        >
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-2">
                              <button
                                type="button"
                                onClick={() => handleInspect(ev.wallet)}
                                title={`Open Wallet X-Ray for ${ev.wallet}`}
                                className="truncate text-left text-[12.5px] font-semibold text-bone transition-colors hover:text-accent hover:underline"
                              >
                                {ev.label}
                              </button>
                              <span
                                className={`shrink-0 font-mono text-[11.5px] font-semibold ${actionTone(
                                  ev.action,
                                  ev.ok,
                                )}`}
                              >
                                {ev.actionLabel}
                              </span>
                              {!ev.ok && (
                                <span className="shrink-0 font-mono text-[10.5px] font-semibold text-down">
                                  Fail
                                </span>
                              )}
                            </div>
                            <div className="mt-0.5 flex items-center gap-2 font-mono text-[11px] tabular-nums text-white/40">
                              <span>{short(ev.wallet, 4)}</span>
                              {ev.slot > 0 && (
                                <>
                                  <span aria-hidden className="text-white/20">
                                    ·
                                  </span>
                                  <span>#{count(ev.slot)}</span>
                                </>
                              )}
                            </div>
                          </div>

                          <div className="flex shrink-0 items-center gap-2">
                            <span className="font-mono text-[11px] tabular-nums text-white/45">
                              {formatEventAge(ev.timestamp, now)}
                            </span>
                            <Way
                              href={`/explorer/tx/${ev.signature}`}
                              title={`Inspect transaction ${ev.signature}`}
                              aria-label={`Inspect transaction ${short(ev.signature, 6)}`}
                              className="inline-flex h-6 items-center gap-0.5 rounded-[5px] border border-white/[0.1] bg-white/[0.02] px-1.5 font-mono text-[11px] text-white/70 transition-colors hover:border-white/25 hover:text-white"
                            >
                              <span>Tx</span>
                              <ArrowUpRight size={11} weight="bold" aria-hidden />
                            </Way>
                          </div>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              ) : (
                <div className="flex flex-col">
                  {/* Add Wallet Form */}
                  <form
                    onSubmit={handleAddWallet}
                    className="space-y-2 border-b border-white/[0.08] bg-[#0a0a0a] p-3"
                  >
                    <div className="flex flex-col gap-1.5">
                      <input
                        type="text"
                        value={addressInput}
                        onChange={(e) => {
                          setAddressInput(e.target.value);
                          if (formError) setFormError(null);
                        }}
                        placeholder="Solana address"
                        aria-label="Solana wallet address"
                        spellCheck={false}
                        autoComplete="off"
                        className="h-8 w-full rounded-[6px] border border-white/[0.1] bg-[#050505] px-2.5 font-mono text-[12px] text-bone outline-none placeholder:font-sans placeholder:text-white/35 focus:border-[#dc2626]/70"
                      />
                      <div className="flex items-center gap-1.5">
                        <input
                          type="text"
                          value={labelInput}
                          onChange={(e) => setLabelInput(e.target.value)}
                          placeholder="Label (optional)"
                          aria-label="Optional wallet label"
                          maxLength={24}
                          autoComplete="off"
                          className="h-8 min-w-0 flex-1 rounded-[6px] border border-white/[0.1] bg-[#050505] px-2.5 text-[12px] text-bone outline-none placeholder:text-white/35 focus:border-[#dc2626]/70"
                        />
                        <button
                          type="submit"
                          className="inline-flex h-8 shrink-0 items-center gap-1 rounded-[6px] border border-[#dc2626]/70 bg-[#dc2626] px-3 text-[12px] font-semibold text-white transition-colors hover:bg-[#b91c1c]"
                        >
                          <Plus size={13} weight="bold" aria-hidden />
                          <span>Add</span>
                        </button>
                      </div>
                    </div>
                    {formError && (
                      <p role="alert" className="text-[11.5px] text-down">
                        {formError}
                      </p>
                    )}
                  </form>

                  {/* Tracked Wallets List */}
                  <div className="max-h-[250px] overflow-y-auto overscroll-contain [scrollbar-width:thin]">
                    {wallets.length === 0 ? (
                      <div className="px-4 py-6 text-center text-[12px] text-white/45">
                        Track up to {MAX_TRACKED_WALLETS} wallets for live Geyser alerts.
                      </div>
                    ) : (
                      <ul className="divide-y divide-white/[0.06]">
                        {wallets.map((w) => {
                          const isEditing = editingAddress === w.address;
                          return (
                            <li
                              key={w.address}
                              className="flex items-center justify-between gap-2 px-3 py-2 transition-colors hover:bg-white/[0.025]"
                            >
                              <div className="min-w-0 flex-1">
                                {isEditing ? (
                                  <form
                                    onSubmit={(e) => {
                                      e.preventDefault();
                                      handleCommitEdit(w.address);
                                    }}
                                    className="flex items-center gap-1"
                                  >
                                    <input
                                      type="text"
                                      value={editDraft}
                                      onChange={(e) => setEditDraft(e.target.value)}
                                      maxLength={24}
                                      aria-label={`Rename wallet ${w.address}`}
                                      autoFocus
                                      onBlur={() => handleCommitEdit(w.address)}
                                      className="h-6 min-w-0 flex-1 rounded-[5px] border border-[#dc2626]/60 bg-[#0a0a0a] px-1.5 text-[12px] text-bone outline-none"
                                    />
                                    <button
                                      type="submit"
                                      aria-label="Save label"
                                      className="grid size-6 shrink-0 place-items-center rounded-[5px] border border-white/[0.1] text-up hover:border-up/50"
                                    >
                                      <Check size={12} weight="bold" aria-hidden />
                                    </button>
                                  </form>
                                ) : (
                                  <div className="flex items-center gap-1.5">
                                    <button
                                      type="button"
                                      onClick={() => handleInspect(w.address)}
                                      title={w.address}
                                      className="truncate text-left text-[12.5px] font-semibold text-bone transition-colors hover:text-accent"
                                    >
                                      {w.label}
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => handleStartEdit(w.address, w.label)}
                                      aria-label={`Rename ${w.label}`}
                                      title="Rename label"
                                      className="grid size-5 shrink-0 place-items-center rounded-[4px] text-white/30 transition-colors hover:bg-white/[0.06] hover:text-white/80"
                                    >
                                      <PencilSimple size={11} weight="bold" aria-hidden />
                                    </button>
                                  </div>
                                )}
                                <p className="truncate font-mono text-[11px] text-white/45" title={w.address}>
                                  {short(w.address, 6)}
                                </p>
                              </div>

                              <div className="flex shrink-0 items-center gap-1">
                                <button
                                  type="button"
                                  onClick={() => handleInspect(w.address)}
                                  aria-label={`Open X-Ray for ${w.label}`}
                                  className="inline-flex h-7 items-center gap-1 rounded-[6px] border border-white/[0.1] bg-white/[0.02] px-2 text-[11.5px] font-medium text-white/80 transition-colors hover:border-[#dc2626]/50 hover:bg-[#dc2626]/10 hover:text-white"
                                >
                                  <Scan size={12} weight="bold" aria-hidden />
                                  <span>X-Ray</span>
                                </button>
                                <button
                                  type="button"
                                  onClick={() => untrack(w.address)}
                                  aria-label={`Remove ${w.label}`}
                                  title="Remove wallet"
                                  className="grid size-7 place-items-center rounded-[6px] border border-white/[0.08] text-white/45 transition-colors hover:border-down/50 hover:bg-down/10 hover:text-down"
                                >
                                  <Trash size={13} weight="bold" aria-hidden />
                                </button>
                              </div>
                            </li>
                          );
                        })}
                      </ul>
                    )}
                  </div>
                </div>
              )}
            </div>
            </motion.section>
          </div>
        )}
      </AnimatePresence>
    </>
  );
}

function LiveActivityToast({
  event,
  onInspect,
  onDismiss,
}: {
  event: TrackedActivityEvent;
  onInspect: (address: string) => void;
  onDismiss: () => void;
}): React.JSX.Element {
  return (
    <motion.div
      role="status"
      aria-live="polite"
      initial={{ opacity: 0, y: 8, scale: 0.98 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      exit={{ opacity: 0, y: 6, scale: 0.98 }}
      transition={{ duration: 0.16, ease: [0.16, 1, 0.3, 1] }}
      className="pointer-events-auto mb-2 flex max-w-[calc(100vw-24px)] items-center gap-2.5 rounded-[9px] border border-white/[0.1] border-l-2 border-l-[#dc2626] bg-[#0a0a0a]/96 px-3 py-2 shadow-[0_14px_38px_rgba(0,0,0,0.8)] backdrop-blur-md"
    >
      <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-[#dc2626]" />
      <span className="min-w-0 max-w-[110px] truncate text-[12.5px] font-semibold text-bone">
        {event.label}
      </span>
      <span className={`shrink-0 font-mono text-[11.5px] font-semibold ${actionTone(event.action, event.ok)}`}>
        {event.actionLabel}
      </span>
      <div className="flex shrink-0 items-center gap-1 border-l border-white/[0.08] pl-2">
        <button
          type="button"
          onClick={() => {
            onInspect(event.wallet);
            onDismiss();
          }}
          className="inline-flex h-6 items-center gap-1 rounded-[5px] border border-white/[0.1] bg-white/[0.03] px-1.5 text-[11px] font-semibold text-white/85 transition-colors hover:border-[#dc2626]/60 hover:text-white"
        >
          <Scan size={11} weight="bold" aria-hidden />
          <span>X-Ray</span>
        </button>
        <Way
          href={`/explorer/tx/${event.signature}`}
          onClick={onDismiss}
          aria-label={`View transaction ${short(event.signature, 6)}`}
          className="inline-flex h-6 items-center gap-0.5 rounded-[5px] border border-white/[0.1] bg-white/[0.03] px-1.5 font-mono text-[11px] text-white/75 transition-colors hover:border-white/25 hover:text-white"
        >
          <span>Tx</span>
          <ArrowUpRight size={11} weight="bold" aria-hidden />
        </Way>
        <button
          type="button"
          onClick={onDismiss}
          aria-label="Dismiss alert"
          className="grid size-6 place-items-center rounded-[5px] text-white/45 transition-colors hover:bg-white/[0.07] hover:text-white"
        >
          <X size={12} weight="bold" aria-hidden />
        </button>
      </div>
    </motion.div>
  );
}
