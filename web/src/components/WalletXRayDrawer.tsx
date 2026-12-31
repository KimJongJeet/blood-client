"use client";

import {
  ArrowLeft,
  ArrowsClockwise,
  ArrowUpRight,
  Broadcast,
  Check,
  Copy,
  GitBranch,
  Scan,
  X,
} from "@phosphor-icons/react";
import { AnimatePresence, motion } from "motion/react";
import type React from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { SolMark } from "@/components/icons/BrandIcons";
import {
  SpoofedTerminalMark,
  TerminalOriginMark,
} from "@/components/icons/TerminalIcons";
import { toClipboard } from "@/lib/clipboard";
import type {
  ExplorerAddressData,
  ExplorerAddressPosition,
  ExplorerAddressTrade,
  ExplorerNvmeSignature,
  ExplorerNvmeToken,
} from "@/lib/explorer-read";
import { count, short } from "@/lib/format";
import { age, amount, dollars } from "@/lib/money";
import { ORIGIN, terminalMeta } from "@/lib/trade-origin";
import { useWalletTracker } from "@/lib/use-wallet-tracker";
import {
  isValidSolanaAddress,
  WALLET_XRAY_OPEN_EVENT,
} from "@/lib/wallet-tracker";
import { Way } from "./Way";

type XRayTab = "tokens" | "trades" | "onchain";

function trimCompactFixed(value: number, maxDecimals: number): string {
  return Number(value.toFixed(maxDecimals)).toLocaleString("en-US", {
    maximumFractionDigits: maxDecimals,
  });
}

function formatCompactBalance(uiAmount: number, uiAmountString: string): string {
  if (!Number.isFinite(uiAmount) || uiAmount <= 0) {
    return uiAmountString && uiAmountString !== "0" ? uiAmountString : "0";
  }
  if (uiAmount >= 999.995e12) return `${trimCompactFixed(uiAmount / 1e15, 2)}Q`;
  if (uiAmount >= 999.995e9) return `${trimCompactFixed(uiAmount / 1e12, 2)}T`;
  if (uiAmount >= 999.995e6) return `${trimCompactFixed(uiAmount / 1e9, 2)}B`;
  if (uiAmount >= 999.995e3) return `${trimCompactFixed(uiAmount / 1e6, 2)}M`;
  if (uiAmount >= 1_000) return trimCompactFixed(uiAmount, 2);
  if (uiAmount >= 1) return trimCompactFixed(uiAmount, 4);
  if (uiAmount < 0.000001) return "<0.000001";
  return Number(uiAmount.toFixed(6)).toString();
}

function formatSol(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return "-";
  if (value === 0) return "0";
  const abs = Math.abs(value);
  const sign = value < 0 ? "-" : "";
  if (abs < 0.0001) return `${sign}<0.0001`;
  if (abs < 0.01) return `${sign}${Number(abs.toFixed(4))}`;
  if (abs < 1) return `${sign}${Number(abs.toFixed(3))}`;
  if (abs < 100) return `${sign}${Number(abs.toFixed(2))}`;
  if (abs < 10_000) return `${sign}${Number(abs.toFixed(1)).toLocaleString("en-US")}`;
  return `${sign}${amount(abs)}`;
}

function formatSignedDollars(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return "-";
  if (Math.abs(value) < 0.005) return "$0";
  const formatted = dollars(Math.abs(value));
  return value > 0 ? `+${formatted}` : `-${formatted}`;
}

function normalizeMs(ts: number | null | undefined): number | null {
  if (ts == null || !Number.isFinite(ts) || ts <= 0) return null;
  return ts > 1e12 ? ts : ts * 1000;
}

function formatRelativeAge(ts: number | null | undefined, now: number | null): string {
  const ms = normalizeMs(ts);
  if (ms === null || now === null) return "-";
  const diffSec = Math.max(0, (now - ms) / 1000);
  if (diffSec < 2) return "now";
  return `${age(diffSec)} ago`;
}

function formatUtc(ts: number | null | undefined): string | undefined {
  const ms = normalizeMs(ts);
  if (ms === null) return undefined;
  try {
    return `${new Date(ms).toISOString().replace("T", " ").slice(0, 19)} UTC`;
  } catch {
    return undefined;
  }
}

function entityTone(kind: ExplorerAddressData["labelKind"]): string {
  switch (kind) {
    case "mixer":
      return "text-down";
    case "bridge":
      return "text-[#fbbf24]";
    case "cex":
      return "text-[#60a5fa]";
    case "bot":
      return "text-[#c4b5fd]";
    default:
      return "text-bone";
  }
}

function sourceCaption(data: ExplorerAddressData): string {
  if (data.rpcCalls === 0) {
    if (data.dataSource === "blood-state") return "Blood NVMe";
    if (data.dataSource === "mixed") return "Blood SVM + NVMe";
    return "Blood SVM";
  }
  if (data.source === "blood") return "Blood SVM";
  if (data.source === "blood+rpc") return "Blood + RPC";
  return "RPC Fallback";
}

/**
 * Global right-side 0-RPC Wallet X-Ray slide-over drawer.
 * Triggered anywhere via `openWalletXRay(address)` (`WALLET_XRAY_OPEN_EVENT`) without leaving
 * the user's active chart, screener, or explorer page.
 */
export function WalletXRayDrawer(): React.JSX.Element {
  const { isTracked, track, untrack } = useWalletTracker();

  const [address, setAddress] = useState<string | null>(null);
  const [history, setHistory] = useState<string[]>([]);
  const [data, setData] = useState<ExplorerAddressData | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<XRayTab>("tokens");
  const [copied, setCopied] = useState(false);
  const [trackNotice, setTrackNotice] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [now, setNow] = useState<number | null>(null);

  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const closeBtnRef = useRef<HTMLButtonElement>(null);

  const close = useCallback(() => {
    setAddress(null);
    setHistory([]);
    setTrackNotice(null);
  }, []);

  const inspectAddress = useCallback((nextAddress: string, pushHistory = true) => {
    const trimmed = nextAddress.trim();
    if (!isValidSolanaAddress(trimmed)) return;
    setAddress((current) => {
      if (current && current !== trimmed && pushHistory) {
        setHistory((prev) => [...prev.slice(-11), current]);
      } else if (!current) {
        setHistory([]);
      }
      return trimmed;
    });
    setTab("tokens");
    setTrackNotice(null);
  }, []);

  const goBack = useCallback(() => {
    setHistory((prev) => {
      if (prev.length === 0) return prev;
      const previous = prev[prev.length - 1];
      setAddress(previous);
      setTab("tokens");
      setTrackNotice(null);
      return prev.slice(0, -1);
    });
  }, []);

  // Listen for global `blood:open-wallet-xray` events.
  useEffect(() => {
    const onOpen = (event: Event) => {
      const detail = (event as CustomEvent<{ address?: unknown }>).detail;
      const next = typeof detail?.address === "string" ? detail.address.trim() : "";
      if (!isValidSolanaAddress(next)) return;
      inspectAddress(next, true);
    };
    window.addEventListener(WALLET_XRAY_OPEN_EVENT, onOpen);
    return () => window.removeEventListener(WALLET_XRAY_OPEN_EVENT, onOpen);
  }, [inspectAddress]);

  // Dismiss on Escape key while open.
  useEffect(() => {
    if (!address) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        close();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [address, close]);

  // Move keyboard focus into drawer when opened.
  useEffect(() => {
    if (address) {
      closeBtnRef.current?.focus();
    }
  }, [address]);

  // Keep relative timestamps fresh while open.
  useEffect(() => {
    if (!address) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 5_000);
    return () => clearInterval(timer);
  }, [address]);

  useEffect(() => () => clearTimeout(copyTimerRef.current), []);

  // Fetch 0-RPC Blood SVM + Blood State NVMe wallet intelligence.
  useEffect(() => {
    if (!address) {
      setData(null);
      setError(null);
      setLoading(false);
      return;
    }

    const controller = new AbortController();
    setLoading(true);
    setError(null);

    fetch(`/api/explorer/address/${encodeURIComponent(address)}`, {
      signal: controller.signal,
      cache: "no-store",
    })
      .then(async (res) => {
        if (!res.ok) {
          let message = `Unable to inspect wallet (${res.status}).`;
          try {
            const body = (await res.json()) as { error?: string };
            if (body?.error) message = body.error;
          } catch {
            // Keep default message.
          }
          throw new Error(message);
        }
        return (await res.json()) as ExplorerAddressData;
      })
      .then((payload) => {
        setData(payload);
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        setError(err instanceof Error ? err.message : "Failed to load wallet X-Ray.");
        setLoading(false);
      });

    return () => controller.abort();
  }, [address, reloadNonce]);

  const handleCopyAddress = useCallback(async () => {
    if (!address) return;
    if (!(await toClipboard(address))) return;
    setCopied(true);
    clearTimeout(copyTimerRef.current);
    copyTimerRef.current = setTimeout(() => setCopied(false), 1_500);
  }, [address]);

  const tracked = address ? isTracked(address) : false;

  // Only display data that belongs to the currently inspected address (prevents stale flash on funder pivot).
  const activeData = data && address && data.address === address ? data : null;

  const handleToggleTrack = useCallback(() => {
    if (!address) return;
    setTrackNotice(null);
    if (tracked) {
      untrack(address);
      return;
    }
    const label = activeData?.label ?? undefined;
    const res = track(address, label);
    if (!res.ok && res.reason) {
      setTrackNotice(res.reason);
    }
  }, [address, activeData?.label, track, tracked, untrack]);

  // Cross-index positions by mint so NVMe token rows inherit symbols & USD values when available.
  const positionByMint = useMemo(() => {
    const map = new Map<string, ExplorerAddressPosition>();
    if (!activeData) return map;
    for (const pos of activeData.positions) {
      map.set(pos.mint, pos);
    }
    return map;
  }, [activeData]);

  const nvmeTokens = activeData?.nvmeTokens ?? [];
  const nvmeSignatures = activeData?.nvmeSignatures ?? [];
  const hasNvmeTokens = nvmeTokens.length > 0;
  const fallbackPositions = useMemo(
    () => (activeData ? activeData.positions : []),
    [activeData],
  );
  const tokenCount = hasNvmeTokens
    ? nvmeTokens.length
    : fallbackPositions.length > 0
      ? fallbackPositions.length
      : activeData?.rpcTokens.length ?? 0;

  const t22Count = useMemo(
    () => nvmeTokens.reduce((acc, tok) => acc + (tok.program === "token-2022" ? 1 : 0), 0),
    [nvmeTokens],
  );

  const traced = activeData?.traced !== false;
  const tradeCount = traced ? (activeData?.trades.length ?? 0) : null;
  const onChainCount = activeData?.nvmeSignatures ? nvmeSignatures.length : null;

  // Derived stats for the 4-column strip.
  const solUsdWorth =
    activeData?.solBalance != null && activeData.solPrice != null && activeData.solPrice > 0
      ? dollars(activeData.solBalance * activeData.solPrice)
      : null;

  const hasSwapActivity =
    activeData != null &&
    (activeData.stats.buys + activeData.stats.sells > 0 ||
      activeData.stats.holdingsCount > 0 ||
      activeData.stats.holdingsUsd > 0);
  const pnlUsd = activeData?.stats.pnlUsd ?? null;
  const pnlFlat = Math.abs(pnlUsd ?? 0) < 0.005;
  const pnlTone = !hasSwapActivity || pnlUsd === null
    ? "text-white/40"
    : pnlFlat
      ? "text-white/75"
      : pnlUsd > 0
        ? "text-up"
        : "text-down";

  const topMask = activeData?.maskEvents[0] ?? null;
  const topTerminal = activeData?.terminals[0] ?? null;
  const topMaskDecoyMeta = topMask ? terminalMeta(topMask.decoy) : null;

  return (
    <AnimatePresence>
      {address && (
        <div
          key="wallet-xray-layer"
          className="fixed inset-0 z-50 flex justify-end"
          role="presentation"
        >
          {/* Backdrop dim */}
          <motion.div
            aria-hidden="true"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.16, ease: "easeOut" }}
            onClick={close}
            className="fixed inset-0 bg-black/65 backdrop-blur-[2px]"
          />

          {/* Slide-over drawer */}
          <motion.aside
            role="dialog"
            aria-modal="true"
            aria-label={`Wallet X-Ray for ${short(address, 6)}`}
            initial={{ x: "100%" }}
            animate={{ x: 0 }}
            exit={{ x: "100%" }}
            transition={{ duration: 0.22, ease: [0.16, 1, 0.3, 1] }}
            className="relative z-10 flex h-dvh w-full max-w-[460px] flex-col border-l border-white/[0.08] bg-[#050505] shadow-[-24px_0_64px_rgba(0,0,0,0.85)]"
          >
            {/* Header */}
            <header className="shrink-0 border-b border-white/[0.08] bg-[#0a0a0a] px-4 py-3">
              <div className="flex items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-2">
                  {history.length > 0 && (
                    <button
                      type="button"
                      onClick={goBack}
                      aria-label="Back to previous wallet"
                      title="Back to previous wallet"
                      className="grid size-6 shrink-0 place-items-center rounded-[5px] border border-white/[0.1] text-white/65 transition-colors hover:border-white/25 hover:text-white"
                    >
                      <ArrowLeft size={13} weight="bold" aria-hidden />
                    </button>
                  )}
                  <Scan size={15} weight="bold" className="shrink-0 text-[#dc2626]" aria-hidden />
                  <span className="text-[12.5px] font-semibold tracking-[-0.01em] text-white/70">
                    Wallet X-Ray
                  </span>
                  {activeData?.label && (
                    <>
                      <span aria-hidden className="text-white/25">
                        ·
                      </span>
                      <span className={`truncate text-[12px] font-semibold ${entityTone(activeData.labelKind)}`}>
                        {activeData.label}
                      </span>
                    </>
                  )}
                </div>

                <div className="flex shrink-0 items-center gap-2">
                  {activeData && (
                    <span className="hidden font-mono text-[12px] tabular-nums text-white/40 sm:inline">
                      {sourceCaption(activeData)}
                    </span>
                  )}
                  <button
                    ref={closeBtnRef}
                    type="button"
                    onClick={close}
                    aria-label="Close Wallet X-Ray"
                    className="grid size-7 place-items-center rounded-[6px] text-white/55 transition-colors hover:bg-white/[0.08] hover:text-white"
                  >
                    <X size={16} weight="bold" aria-hidden />
                  </button>
                </div>
              </div>

              {/* Address + Copy + Explorer + Track toggle */}
              <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-1.5">
                  <span
                    title={address}
                    className="truncate font-mono text-[15px] font-semibold tracking-[-0.01em] text-bone"
                  >
                    {short(address, 6)}
                  </span>
                  <button
                    type="button"
                    onClick={() => void handleCopyAddress()}
                    aria-label={copied ? "Address copied" : `Copy ${address}`}
                    title={copied ? "Copied" : "Copy address"}
                    className={`grid size-7 shrink-0 place-items-center rounded-[6px] transition-colors hover:bg-white/[0.08] ${
                      copied ? "text-up" : "text-white/50 hover:text-white"
                    }`}
                  >
                    {copied ? (
                      <Check size={14} weight="bold" aria-hidden />
                    ) : (
                      <Copy size={14} weight="bold" aria-hidden />
                    )}
                  </button>
                  <Way
                    href={`/explorer/address/${address}`}
                    onClick={close}
                    aria-label={`Open full Explorer page for ${address}`}
                    className="inline-flex h-7 shrink-0 items-center gap-1 rounded-[6px] border border-white/[0.1] bg-white/[0.02] px-2 text-[12px] font-medium text-white/75 transition-colors hover:border-white/25 hover:text-white"
                  >
                    <span>Explorer</span>
                    <ArrowUpRight size={12} weight="bold" aria-hidden />
                  </Way>
                </div>

                <button
                  type="button"
                  onClick={handleToggleTrack}
                  aria-pressed={tracked}
                  aria-label={tracked ? `Stop tracking ${address}` : `Track ${address} live`}
                  className={`inline-flex h-8 shrink-0 items-center gap-1.5 rounded-[7px] border px-2.5 text-[12px] font-semibold transition-colors ${
                    tracked
                      ? "border-[#dc2626]/70 bg-[#dc2626]/15 text-[#ff6f68] hover:border-[#dc2626] hover:bg-[#dc2626]/25"
                      : "border-white/[0.14] bg-white/[0.03] text-bone hover:border-[#dc2626]/60 hover:bg-[#dc2626]/10 hover:text-white"
                  }`}
                >
                  {tracked ? (
                    <>
                      <Check size={13} weight="bold" aria-hidden />
                      <span>Tracking</span>
                    </>
                  ) : (
                    <>
                      <Broadcast size={13} weight="bold" aria-hidden />
                      <span>Track</span>
                    </>
                  )}
                </button>
              </div>

              {trackNotice && (
                <p role="alert" className="mt-1.5 text-[12px] text-down">
                  {trackNotice}
                </p>
              )}
            </header>

            {/* Body */}
            {loading && !activeData ? (
              <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 py-12 text-center">
                <span
                  aria-hidden
                  className="size-5 animate-spin rounded-full border-2 border-white/15 border-t-[#dc2626]"
                />
                <p className="font-mono text-[12.5px] text-white/55">
                  Reading {short(address, 5)} from Blood SVM &amp; NVMe…
                </p>
              </div>
            ) : error && !activeData ? (
              <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 py-12 text-center">
                <p className="text-[14px] font-semibold text-bone">This wallet cannot be read right now</p>
                <p className="max-w-[34ch] text-[12.5px] text-white/50">{error}</p>
                <button
                  type="button"
                  onClick={() => setReloadNonce((n) => n + 1)}
                  className="inline-flex h-8 items-center gap-1.5 rounded-[7px] border border-[#dc2626]/70 bg-[#dc2626] px-3.5 text-[12.5px] font-semibold text-white transition-colors hover:bg-[#b91c1c]"
                >
                  Retry
                </button>
              </div>
            ) : activeData ? (
              <>
                {/* Crisp 4-column hairline stat strip */}
                <dl className="grid shrink-0 grid-cols-2 gap-px border-b border-white/[0.08] bg-white/[0.08] sm:grid-cols-4">
                  {/* 1. SOL Balance */}
                  <div className="min-w-0 bg-[#050505] px-3 py-2.5">
                    <dt className="truncate text-[12px] font-medium uppercase tracking-[0.04em] text-white/45">
                      SOL Balance
                    </dt>
                    <dd className="mt-1 flex items-center gap-1 truncate font-mono text-[14px] font-semibold tabular-nums text-bone">
                      <SolMark size={12} />
                      <span className="truncate">{formatSol(activeData.solBalance)}</span>
                    </dd>
                    <p className="mt-0.5 truncate font-mono text-[12px] tabular-nums text-white/40">
                      {solUsdWorth ?? "Native SOL"}
                    </p>
                  </div>

                  {/* 2. PnL: what was sold and what is still held, against what was paid */}
                  <div className="min-w-0 bg-[#050505] px-3 py-2.5">
                    <dt className="truncate text-[12px] font-medium uppercase tracking-[0.04em] text-white/45">
                      PnL
                    </dt>
                    <dd className={`mt-1 truncate font-mono text-[14px] font-semibold tabular-nums ${pnlTone}`}>
                      {hasSwapActivity ? formatSignedDollars(pnlUsd) : "-"}
                    </dd>
                    <p className="mt-0.5 truncate font-mono text-[12px] tabular-nums text-white/40">
                      {hasSwapActivity ? (
                        <>
                          <span className="text-up">{count(activeData.stats.buys)}B</span>
                          <span className="mx-1 text-white/25">/</span>
                          <span className="text-down">{count(activeData.stats.sells)}S</span>
                        </>
                      ) : traced ? (
                        "No swaps"
                      ) : (
                        "-"
                      )}
                    </p>
                  </div>

                  {/* 3. Token Count */}
                  <div className="min-w-0 bg-[#050505] px-3 py-2.5">
                    <dt className="truncate text-[12px] font-medium uppercase tracking-[0.04em] text-white/45">
                      Tokens
                    </dt>
                    <dd className="mt-1 truncate font-mono text-[14px] font-semibold tabular-nums text-bone">
                      {tokenCount > 0 || activeData.nvmeTokens ? count(tokenCount) : "-"}
                      {activeData.nvmeTokensComplete === false ? "+" : ""}
                    </dd>
                    <p className="mt-0.5 truncate font-mono text-[12px] tabular-nums text-white/40">
                      {hasNvmeTokens
                        ? t22Count > 0
                          ? `${count(tokenCount - t22Count)} SPL · ${count(t22Count)} T22`
                          : "SPL + T22"
                        : "Blood SVM"}
                    </p>
                  </div>

                  {/* 4. Terminal Origin */}
                  <div className="min-w-0 bg-[#050505] px-3 py-2.5">
                    <dt className="truncate text-[12px] font-medium uppercase tracking-[0.04em] text-white/45">
                      Terminal
                    </dt>
                    <dd className="mt-1 flex min-h-[20px] items-center gap-1 truncate">
                      {topMask ? (
                        <TerminalOriginMark
                          origin={topMask.real === ORIGIN.NONE ? ORIGIN.CUSTOM_BOT : topMask.real}
                          masked={topMask.decoy}
                          maskKind={topMask.maskKind}
                          size={14}
                          showLabel
                        />
                      ) : topTerminal ? (
                        <TerminalOriginMark
                          origin={topTerminal.code}
                          size={14}
                          showLabel
                        />
                      ) : (
                        <span className="font-mono text-[13px] text-white/40">{traced ? "Direct" : "-"}</span>
                      )}
                    </dd>
                    <p className="mt-0.5 flex items-center gap-1 truncate font-mono text-[12px] tabular-nums text-white/45">
                      {topMask && topMaskDecoyMeta ? (
                        <>
                          <SpoofedTerminalMark decoyCode={topMask.decoy} size={11} />
                          <span className="truncate text-[#fbbf24]">
                            Faked {topMaskDecoyMeta.shortName}
                          </span>
                        </>
                      ) : topTerminal ? (
                        <span>
                          {count(topTerminal.count)} {topTerminal.count === 1 ? "trade" : "trades"}
                        </span>
                      ) : (
                        <span>{traced ? "No router" : "-"}</span>
                      )}
                    </p>
                  </div>
                </dl>

                {/* Funding Ancestry Line */}
                <div className="flex shrink-0 items-center justify-between gap-2 border-b border-white/[0.08] bg-[#0a0a0a]/80 px-4 py-2 text-[12px]">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <GitBranch size={13} weight="bold" className="shrink-0 text-white/40" aria-hidden />
                    {activeData.fundingChain.length > 0 ? (
                      <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5">
                        <span className="shrink-0 text-white/45">Funded by</span>
                        <button
                          type="button"
                          onClick={() => inspectAddress(activeData.fundingChain[0].funder, true)}
                          title={`Open Wallet X-Ray for funder ${activeData.fundingChain[0].funder}`}
                          className={`truncate font-mono text-[12px] font-semibold transition-colors hover:text-accent hover:underline ${entityTone(
                            activeData.fundingChain[0].funderKind,
                          )}`}
                        >
                          {activeData.fundingChain[0].funderLabel ?? short(activeData.fundingChain[0].funder, 4)}
                        </button>
                        <span className="shrink-0 font-mono text-[12px] tabular-nums text-white/55">
                          {formatSol(activeData.fundingChain[0].sol)} SOL
                        </span>
                        {activeData.fundingChain.length > 1 && (
                          <>
                            <span aria-hidden className="text-white/25">
                              ·
                            </span>
                            <button
                              type="button"
                              onClick={() =>
                                inspectAddress(
                                  activeData.fundingChain[activeData.fundingChain.length - 1].funder,
                                  true,
                                )
                              }
                              title={`Inspect root ancestor ${activeData.fundingChain[activeData.fundingChain.length - 1].funder}`}
                              className="shrink-0 font-mono text-[12px] tabular-nums text-white/45 transition-colors hover:text-bone hover:underline"
                            >
                              {count(activeData.fundingChain.length)} hops
                            </button>
                          </>
                        )}
                      </div>
                    ) : (
                      <span className="truncate text-white/40">
                        {traced ? "No SOL funding edge indexed" : "-"}
                      </span>
                    )}
                  </div>

                  {activeData.fundedChildren.length > 0 && (
                    <span className="shrink-0 font-mono text-[12px] tabular-nums text-[#fbbf24]">
                      Funded {count(activeData.fundedChildren.length)}
                    </span>
                  )}
                </div>

                {/* 3 Interactive Tabs */}
                <div
                  role="tablist"
                  aria-label="Wallet X-Ray sections"
                  className="grid shrink-0 grid-cols-3 border-b border-white/[0.08] bg-[#080809]"
                >
                  {(
                    [
                      { id: "tokens", label: "Tokens", total: tokenCount > 0 || activeData.nvmeTokens ? tokenCount : null },
                      { id: "trades", label: "Trades", total: tradeCount },
                      { id: "onchain", label: "On-Chain", total: onChainCount },
                    ] as const
                  ).map((item) => {
                    const active = tab === item.id;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        role="tab"
                        aria-selected={active}
                        onClick={() => setTab(item.id)}
                        className={`relative flex h-9 items-center justify-center gap-1.5 text-[12.5px] font-semibold transition-colors ${
                          active ? "text-bone" : "text-white/50 hover:text-white/85"
                        }`}
                      >
                        <span>{item.label}</span>
                        <span
                          className={`font-mono text-[12px] font-medium tabular-nums ${
                            active ? "text-accent" : "text-white/40"
                          }`}
                        >
                          {item.total === null ? "-" : count(item.total)}
                        </span>
                        {active && (
                          <span aria-hidden className="absolute inset-x-3 bottom-0 h-[2px] bg-[#dc2626]" />
                        )}
                      </button>
                    );
                  })}
                </div>

                {/* Scrollable Tab Panel */}
                <div
                  role="tabpanel"
                  className="min-h-0 flex-1 overflow-y-auto overscroll-contain bg-[#050505] [scrollbar-width:thin]"
                >
                  {tab === "tokens" && (
                    <XRayTokensList
                      nvmeTokens={nvmeTokens}
                      unread={!activeData.nvmeTokens}
                      positions={fallbackPositions}
                      rpcTokens={activeData.rpcTokens}
                      positionByMint={positionByMint}
                      onNavigate={close}
                    />
                  )}
                  {tab === "trades" && (
                    <XRayTradesList
                      trades={activeData.trades}
                      unread={!traced}
                      now={now}
                      onNavigate={close}
                    />
                  )}
                  {tab === "onchain" && (
                    <XRayOnChainList
                      signatures={nvmeSignatures}
                      unread={!activeData.nvmeSignatures}
                      now={now}
                      onNavigate={close}
                    />
                  )}
                </div>

                {/* Ultra-thin Telemetry Footer */}
                <footer className="flex shrink-0 items-center justify-between gap-2 border-t border-white/[0.08] bg-[#0a0a0a] px-4 py-2 font-mono text-[12px] text-white/40">
                  <span className="truncate tabular-nums">
                    {sourceCaption(activeData)}
                    {loading ? " · updating…" : ""}
                  </span>
                  <div className="flex shrink-0 items-center gap-2.5">
                    <button
                      type="button"
                      onClick={() => setReloadNonce((n) => n + 1)}
                      aria-label="Refresh wallet X-Ray"
                      className="inline-flex items-center gap-1 text-white/50 transition-colors hover:text-white"
                    >
                      <ArrowsClockwise
                        size={12}
                        weight="bold"
                        className={loading ? "animate-spin text-[#dc2626]" : ""}
                        aria-hidden
                      />
                      <span>Refresh</span>
                    </button>
                    <span className="hidden text-white/25 sm:inline">Esc to close</span>
                  </div>
                </footer>
              </>
            ) : null}
          </motion.aside>
        </div>
      )}
    </AnimatePresence>
  );
}

function XRayTokensList({
  nvmeTokens,
  unread,
  positions,
  rpcTokens,
  positionByMint,
  onNavigate,
}: {
  nvmeTokens: ExplorerNvmeToken[];
  /** Nobody could read the list. */
  unread: boolean;
  positions: ExplorerAddressPosition[];
  rpcTokens: { mint: string; amount: number }[];
  positionByMint: ReadonlyMap<string, ExplorerAddressPosition>;
  onNavigate: () => void;
}): React.JSX.Element {
  if (nvmeTokens.length > 0) {
    return (
      <ul className="divide-y divide-white/[0.06]">
        {nvmeTokens.map((tok) => {
          const pos = positionByMint.get(tok.mint);
          const displaySymbol = tok.symbol || pos?.symbol || short(tok.mint, 4);
          const displayName = tok.name || pos?.name || null;
          const usdValue =
            tok.valueUsd != null && tok.valueUsd > 0
              ? tok.valueUsd
              : pos?.worthUsd
                ? pos.worthUsd
                : null;

          return (
            <li key={`${tok.pubkey}-${tok.mint}`}>
              <Way
                href={`/screener/${tok.mint}`}
                onClick={onNavigate}
                title={`Open ${displaySymbol} (${tok.mint}) in Screener`}
                className="group flex items-center justify-between gap-3 px-4 py-2.5 transition-colors hover:bg-white/[0.03]"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex items-baseline gap-1.5">
                    <span className="truncate text-[13px] font-semibold text-bone transition-colors group-hover:text-accent">
                      {displaySymbol}
                    </span>
                    {tok.program === "token-2022" && (
                      <span className="shrink-0 font-mono text-[12px] font-medium text-white/40">
                        T22
                      </span>
                    )}
                  </div>
                  <p className="mt-0.5 truncate font-mono text-[12px] text-white/40">
                    {displayName && displayName !== displaySymbol
                      ? `${displayName} · ${short(tok.mint, 4)}`
                      : short(tok.mint, 6)}
                  </p>
                </div>

                <div className="flex shrink-0 items-center gap-2">
                  <div className="max-w-[160px] text-right font-mono tabular-nums">
                    <p
                      title={tok.uiAmountString}
                      className="truncate text-[12.5px] font-semibold text-bone"
                    >
                      {formatCompactBalance(tok.uiAmount, tok.uiAmountString)}
                    </p>
                    {usdValue !== null && (
                      <p className="mt-0.5 text-[12px] text-white/50">{dollars(usdValue)}</p>
                    )}
                  </div>
                  <ArrowUpRight
                    size={13}
                    weight="bold"
                    className="shrink-0 text-white/25 transition-colors group-hover:text-accent"
                    aria-hidden
                  />
                </div>
              </Way>
            </li>
          );
        })}
      </ul>
    );
  }

  if (positions.length > 0) {
    return (
      <ul className="divide-y divide-white/[0.06]">
        {positions.map((pos) => {
          const pnlFlat = pos.pnlUsd === null || Math.abs(pos.pnlUsd) < 0.005;
          const pnlTone = pnlFlat ? "text-white/50" : pos.pnlUsd! > 0 ? "text-up" : "text-down";
          return (
            <li key={pos.mint}>
              <Way
                href={`/screener/${pos.mint}`}
                onClick={onNavigate}
                title={`Open ${pos.symbol} (${pos.mint}) in Screener`}
                className="group flex items-center justify-between gap-3 px-4 py-2.5 transition-colors hover:bg-white/[0.03]"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex items-baseline gap-1.5">
                    <span className="truncate text-[13px] font-semibold text-bone transition-colors group-hover:text-accent">
                      {pos.symbol || short(pos.mint, 4)}
                    </span>
                    {pos.early && (
                      <span className="shrink-0 font-mono text-[12px] font-semibold text-accent">
                        Early
                      </span>
                    )}
                  </div>
                  <p className="mt-0.5 truncate font-mono text-[12px] text-white/40">
                    {pos.name && pos.name !== pos.symbol
                      ? `${pos.name} · ${short(pos.mint, 4)}`
                      : short(pos.mint, 6)}
                  </p>
                </div>

                <div className="flex shrink-0 items-center gap-2">
                  <div className="text-right font-mono tabular-nums">
                    <p className="text-[12.5px] font-semibold text-bone">
                      {pos.amount === null ? "-" : pos.amount > 0 ? amount(pos.amount) : "0"}
                    </p>
                    <p className="mt-0.5 text-[12px]">
                      {pos.worthUsd ? (
                        <span className="text-white/55">{dollars(pos.worthUsd)}</span>
                      ) : (
                        <span className={pnlTone}>{formatSignedDollars(pos.pnlUsd)}</span>
                      )}
                    </p>
                  </div>
                  <ArrowUpRight
                    size={13}
                    weight="bold"
                    className="shrink-0 text-white/25 transition-colors group-hover:text-accent"
                    aria-hidden
                  />
                </div>
              </Way>
            </li>
          );
        })}
      </ul>
    );
  }

  if (rpcTokens.length > 0) {
    return (
      <ul className="divide-y divide-white/[0.06]">
        {rpcTokens.map((tok) => (
          <li key={tok.mint}>
            <Way
              href={`/screener/${tok.mint}`}
              onClick={onNavigate}
              className="group flex items-center justify-between gap-3 px-4 py-2.5 transition-colors hover:bg-white/[0.03]"
            >
              <span className="truncate font-mono text-[12.5px] font-medium text-bone transition-colors group-hover:text-accent">
                {short(tok.mint, 6)}
              </span>
              <div className="flex shrink-0 items-center gap-2 font-mono text-[12.5px] tabular-nums text-bone">
                <span>{amount(tok.amount)}</span>
                <ArrowUpRight
                  size={13}
                  weight="bold"
                  className="text-white/25 transition-colors group-hover:text-accent"
                  aria-hidden
                />
              </div>
            </Way>
          </li>
        ))}
      </ul>
    );
  }

  return (
    <div className="px-6 py-12 text-center">
      <p className="text-[13.5px] font-semibold text-bone">{unread ? "The tokens cannot be read right now" : "No token holdings"}</p>
      {!unread && (
        <p className="mt-1 text-[12px] text-white/45">
          No non-zero SPL or Token-2022 balances indexed for this wallet.
        </p>
      )}
    </div>
  );
}

function XRayTradesList({
  trades,
  unread,
  now,
  onNavigate,
}: {
  trades: ExplorerAddressTrade[];
  /** Nobody could read the list. */
  unread: boolean;
  now: number | null;
  onNavigate: () => void;
}): React.JSX.Element {
  if (trades.length === 0) {
    return (
      <div className="px-6 py-12 text-center">
        <p className="text-[13.5px] font-semibold text-bone">{unread ? "The trades cannot be read right now" : "No recent swaps"}</p>
        {!unread && (
          <p className="mt-1 text-[12px] text-white/45">
            Blood SVM swap history for this wallet will appear here once active.
          </p>
        )}
      </div>
    );
  }

  return (
    <ul className="divide-y divide-white/[0.06]">
      {trades.map((t, idx) => {
        const isSpoof = t.masked > 0 && t.masked !== t.origin;
        const decoyMeta = isSpoof ? terminalMeta(t.masked) : null;

        return (
          <li
            key={`${t.sig}-${idx}`}
            className={`px-4 py-2.5 transition-colors hover:bg-white/[0.03] ${
              isSpoof ? "border-l-2 border-l-[#fbbf24] bg-[#fbbf24]/[0.05]" : ""
            }`}
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-2">
                <span
                  className={`w-[34px] shrink-0 font-mono text-[12px] font-semibold ${
                    t.buy ? "text-up" : "text-down"
                  }`}
                >
                  {t.buy ? "Buy" : "Sell"}
                </span>
                <Way
                  href={`/screener/${t.mint}`}
                  onClick={onNavigate}
                  title={`${t.symbol} (${t.mint})`}
                  className="truncate text-[13px] font-semibold text-bone transition-colors hover:text-accent hover:underline"
                >
                  {t.symbol || short(t.mint, 4)}
                </Way>
                <TerminalOriginMark
                  origin={t.origin}
                  masked={t.masked}
                  maskKind={t.maskKind}
                  size={14}
                  showDecoyLogo={isSpoof}
                />
                {isSpoof && decoyMeta && (
                  <span className="hidden truncate font-mono text-[12px] text-[#fbbf24] sm:inline">
                    faking {decoyMeta.shortName}
                  </span>
                )}
              </div>

              <div className="shrink-0 text-right font-mono tabular-nums">
                <span className="text-[12.5px] font-semibold text-bone">
                  {dollars(t.usd)}
                </span>
                <span className="ml-1.5 text-[12px] text-white/45">
                  {formatSol(t.sol)} SOL
                </span>
              </div>
            </div>

            <div className="mt-1 flex items-center justify-between gap-2 font-mono text-[12px] tabular-nums text-white/40">
              <span title={formatUtc(t.at)}>{formatRelativeAge(t.at, now)}</span>
              <Way
                href={`/explorer/tx/${t.sig}`}
                onClick={onNavigate}
                title={t.sig}
                className="inline-flex items-center gap-0.5 text-white/55 transition-colors hover:text-white hover:underline"
              >
                <span>{short(t.sig, 6)}</span>
                <ArrowUpRight size={11} weight="bold" aria-hidden />
              </Way>
            </div>
          </li>
        );
      })}
    </ul>
  );
}

function XRayOnChainList({
  signatures,
  unread,
  now,
  onNavigate,
}: {
  signatures: ExplorerNvmeSignature[];
  /** Nobody could read the list. */
  unread: boolean;
  now: number | null;
  onNavigate: () => void;
}): React.JSX.Element {
  if (signatures.length === 0) {
    return (
      <div className="px-6 py-12 text-center">
        <p className="text-[13.5px] font-semibold text-bone">{unread ? "The signatures cannot be read right now" : "No on-chain signatures"}</p>
        {!unread && (
          <p className="mt-1 text-[12px] text-white/45">
            Recent Blood-first NVMe signatures for this wallet will appear here.
          </p>
        )}
      </div>
    );
  }

  return (
    <ul className="divide-y divide-white/[0.06]">
      {signatures.map((sig) => (
        <li
          key={sig.signature}
          className="flex items-center justify-between gap-3 px-4 py-2.5 transition-colors hover:bg-white/[0.03]"
        >
          <div className="min-w-0 flex-1">
            <Way
              href={`/explorer/tx/${sig.signature}`}
              onClick={onNavigate}
              title={sig.signature}
              className="inline-flex max-w-full items-center gap-1 font-mono text-[12.5px] font-medium text-bone transition-colors hover:text-accent hover:underline"
            >
              <span className="truncate">{short(sig.signature, 8)}</span>
              <ArrowUpRight size={11} weight="bold" className="shrink-0 text-white/35" aria-hidden />
            </Way>
            <div className="mt-0.5 flex items-center gap-2 font-mono text-[12px] tabular-nums text-white/40">
              <Way
                href={`/explorer/block/${sig.slot}`}
                onClick={onNavigate}
                className="transition-colors hover:text-white hover:underline"
              >
                #{count(sig.slot)}
              </Way>
              <span aria-hidden className="text-white/20">
                ·
              </span>
              <span title={formatUtc(sig.blockTime)}>
                {formatRelativeAge(sig.blockTime, now)}
              </span>
            </div>
          </div>

          <span
            title={sig.err ?? undefined}
            className={`shrink-0 font-mono text-[12px] font-semibold ${
              sig.ok ? "text-up" : "text-down"
            }`}
          >
            {sig.ok ? "OK" : "Fail"}
          </span>
        </li>
      ))}
    </ul>
  );
}
