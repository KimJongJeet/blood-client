"use client";

import { ArrowUp, CaretDown, Funnel, Scan, X } from "@phosphor-icons/react";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { MAYHEM_AGENT, MAYHEM_NAME } from "@/lib/forensics/known";
import type { ForensicsCluster, ForensicsNode } from "@/lib/forensics-read";
import { short } from "@/lib/format";
import type { Market } from "@/lib/market";
import { age, amount, dollars } from "@/lib/money";
import type { SafetyReport } from "@/lib/more";
import { summarizeWalletTerminals } from "@/lib/trade-origin";
import { type Trade, type Trades as TradesPage, useTradesOf } from "@/lib/trades";
import { hasChart } from "@/lib/unread/merge";
import { resolveWalletRoles, type WalletRoleBadge } from "@/lib/wallet-roles";
import { openWalletXRay } from "@/lib/wallet-tracker";
import { MayhemMark, SolMark } from "../icons/BrandIcons";
import { SpoofMaskMark, TerminalOriginMark } from "../icons/TerminalIcons";
import { WalletRoleIcons } from "../icons/WalletRoleIcons";
import styles from "./market.module.css";
import { Look, Price, useNow } from "./parts";
import { EVERY, type Kind } from "./Trades";
import { useWalletInspector, WalletTrigger } from "./WalletHoverCard";

type TapeFilter = "all" | "mine" | "dev" | "bundlers" | "whales";
type AmountUnit = "sol" | "usd";

const FILTERS: readonly [id: TapeFilter, label: string][] = [
  ["all", "All"],
  ["mine", "Mine"],
  ["dev", "Dev"],
  ["bundlers", "Bundlers"],
  ["whales", "Whales"],
];

const SIDES: readonly [side: Kind["side"], label: string][] = [
  ["all", "All"],
  ["buys", "Buys"],
  ["sells", "Sells"],
];

const SIZES: readonly [least: number, label: string][] = [
  [0, "Size"],
  [100, "$100+"],
  [500, "$500+"],
  [1_000, "$1K+"],
  [10_000, "$10K+"],
];

const COLUMNS =
  "grid items-center gap-x-1 px-1.5 grid-cols-[50px_50px_minmax(0,1fr)_28px]";

/** Duration in ms a newly arrived trade row stays highlighted. */
const NEW_MS = 2_500;
/** Cap rendered DOM rows so the live tape stays 60fps beside the chart. */
const MAX_ROWS = 150;
const WHALE_FILTER_USD = 500;
const BLANK = Array.from({ length: 24 }, (_, i) => i);

/** Compact SOL amount without a trailing unit (the column header shows SOL). */
function compactSol(n: number | null): string {
  if (n === null || !Number.isFinite(n)) return "-";
  if (n === 0) return "0";
  const abs = Math.abs(n);
  if (abs < 0.001) return "<0.001";
  if (abs < 0.1) return abs.toFixed(3);
  if (abs < 100) return abs.toFixed(2);
  if (abs < 1_000) return abs.toFixed(1);
  return amount(abs);
}

/** High-density live trade stream designed to sit beside the chart on desktop. */
export function LiveTape({
  mint,
  page: { trades: all },
  market,
  sol,
  safety,
  myWallet,
  onPickWallet,
  who = null,
  onWho,
  kind,
  onKind,
}: {
  mint: string;
  page: TradesPage;
  market: Market | null;
  sol: number | null;
  safety: SafetyReport | null;
  myWallet: string | null;
  onPickWallet: (wallet: string) => void;
  who?: string | null;
  onWho?: (wallet: string | null) => void;
  kind?: Kind;
  onKind?: (kind: Kind) => void;
}) {
  const now = useNow();
  const [filter, setFilter] = useState<TapeFilter>("all");
  const [maskedOnly, setMaskedOnly] = useState(false);
  const [unit, setUnit] = useState<AmountUnit>("sol");
  const [filterOpen, setFilterOpen] = useState(false);
  const [localKind, setLocalKind] = useState<Kind>(EVERY);
  const [over, setOver] = useState(false);
  const [down, setDown] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const top = useRef<string | null>(null);
  const seen = useRef(new Map<string, number>());

  useEffect(() => {
    setLocalKind(EVERY);
    setMaskedOnly(false);
  }, [mint]);

  const maskedCount = useMemo(
    () => (all ?? []).reduce((n, t) => n + (t.masked ? 1 : 0), 0),
    [all],
  );

  const activeWho = who ?? null;
  const activeKind = kind ?? localKind;
  const hasKindFilter = activeKind.side !== "all" || activeKind.least > 0;
  const setKind = useCallback(
    (next: Kind) => {
      if (onKind) onKind(next);
      else setLocalKind(next);
    },
    [onKind],
  );

  const activeFilter: TapeFilter = filter === "mine" && !myWallet ? "all" : filter;

  // In-place wallet focus takes priority over preset filter tabs; otherwise pull history for Mine/Dev.
  const focusedWallet =
    activeWho ??
    (activeFilter === "mine"
      ? myWallet
      : activeFilter === "dev"
        ? (market?.maker ?? null)
        : null);
  const focusedTrades = useTradesOf(mint, focusedWallet);

  const inspector = useWalletInspector();
  const fallbackForensics = useMemo(() => {
    if (inspector) return null;
    const forensics = safety?.forensics;
    const nodeByAddress = new Map<string, ForensicsNode>();
    const clusterById = new Map<number, ForensicsCluster>();
    const clusterNumberById = new Map<number, number>();
    if (!forensics) return { nodeByAddress, clusterById, clusterNumberById };
    for (const node of forensics.nodes) {
      nodeByAddress.set(node.address, node);
    }
    forensics.clusters.forEach((cluster, index) => {
      clusterById.set(cluster.id, cluster);
      clusterNumberById.set(cluster.id, index + 1);
    });
    return { nodeByAddress, clusterById, clusterNumberById };
  }, [inspector, safety]);

  const nodeByAddress = inspector?.nodeByAddress ?? fallbackForensics?.nodeByAddress;
  const clusterById = inspector?.clusterById ?? fallbackForensics?.clusterById;
  const clusterNumberById = inspector?.clusterNumberById ?? fallbackForensics?.clusterNumberById;

  const bundlers = useMemo(() => {
    const set = new Set<string>();
    const forensics = safety?.forensics;
    if (!forensics) return set;
    for (const wallet of forensics.block0Bundlers.wallets) set.add(wallet);
    for (const wallet of forensics.delayedBundlers.wallets) set.add(wallet);
    for (const wallet of forensics.syncWaves?.wallets ?? []) set.add(wallet);
    return set;
  }, [safety]);

  const baseTrades = useMemo(() => {
    if (!all) return null;
    if (activeWho || activeFilter === "mine" || activeFilter === "dev") {
      if (!focusedWallet) return [];
      const merged = new Map<string, Trade>();
      for (const trade of focusedTrades ?? []) merged.set(trade.id, trade);
      for (const trade of all) {
        if (trade.trader === focusedWallet) merged.set(trade.id, trade);
      }
      return [...merged.values()].sort((a, b) => b.at - a.at);
    }
    if (activeFilter === "bundlers") {
      if (!bundlers.size) return [];
      return all.filter((trade) => bundlers.has(trade.trader));
    }
    if (activeFilter === "whales") {
      return all.filter((trade) => trade.usd >= WHALE_FILTER_USD);
    }
    return all;
  }, [all, activeWho, activeFilter, focusedWallet, focusedTrades, bundlers]);

  const trades = useMemo(() => {
    if (!baseTrades) return null;
    if (!maskedOnly && activeKind.side === "all" && activeKind.least <= 0) return baseTrades;
    return baseTrades.filter(
      ({ buy, masked, usd }) =>
        (!maskedOnly || Boolean(masked)) &&
        usd >= activeKind.least &&
        (activeKind.side === "all" || buy === (activeKind.side === "buys")),
    );
  }, [baseTrades, activeKind, maskedOnly]);

  const scopeKey = `${mint}:${activeWho ?? activeFilter}:${activeKind.side}:${activeKind.least}:${maskedOnly ? "masked" : "all"}`;
  const scopeRef = useRef(scopeKey);
  const scopeChanged = scopeRef.current !== scopeKey;

  const still = !scopeChanged && (over || down);
  const cut =
    still && trades ? Math.max(trades.findIndex(({ id }) => id === top.current), 0) : 0;
  const rows = trades ? trades.slice(cut, cut + MAX_ROWS) : null;
  const waiting = cut;
  const fold = scopeChanged ? -1 : (rows?.findIndex(({ id }) => seen.current.has(id)) ?? -1);
  const most = Math.max(...(rows ?? []).map(({ usd }) => usd), 1);

  useEffect(() => {
    if (scopeRef.current !== scopeKey) {
      scopeRef.current = scopeKey;
      seen.current.clear();
      top.current = trades?.[0]?.id ?? null;
      setDown(false);
      box.current?.scrollTo({ top: 0 });
      rows?.forEach(({ id }) => seen.current.set(id, 0));
      return;
    }
    if (!still) top.current = trades?.[0]?.id ?? null;
    rows?.forEach(({ id }, i) => {
      if (!seen.current.has(id)) seen.current.set(id, i < fold ? Date.now() : 0);
    });
  });

  const snapToTop = () => {
    setOver(false);
    setDown(false);
    top.current = trades?.[0]?.id ?? null;
    box.current?.scrollTo({ top: 0 });
  };

  const handlePickTrader = useCallback(
    (trader: string) => {
      if (activeWho === trader) {
        onWho?.(null);
      } else {
        onPickWallet(trader);
      }
      box.current?.scrollTo({ top: 0 });
    },
    [activeWho, onWho, onPickWallet],
  );

  const supply = market?.supply && market.supply > 0 ? market.supply : null;
  const maker = market?.maker ?? inspector?.maker ?? null;
  const resolvedMyWallet = myWallet ?? inspector?.myWallet ?? null;

  const whoFeedMarks = useMemo(() => {
    if (!activeWho || !baseTrades?.length) return undefined;
    const found = new Set<string>();
    for (const trade of baseTrades) {
      if (trade.marks) {
        for (const mark of trade.marks) found.add(mark);
      }
    }
    return found.size ? [...found] : undefined;
  }, [activeWho, baseTrades]);

  const whoTerminal = useMemo(() => {
    if (!activeWho || !baseTrades?.length) return null;
    const summary = summarizeWalletTerminals(baseTrades);
    const topMask = summary.maskEvents[0] ?? null;
    const origin = topMask?.real.code ?? summary.primary?.code ?? null;
    if (!origin && !topMask) return null;
    return {
      origin,
      masked: topMask?.decoy.code ?? null,
      maskKind: topMask?.maskKind ?? null,
      isMasked: Boolean(topMask),
    };
  }, [activeWho, baseTrades]);

  const whoRoles = useMemo(() => {
    if (!activeWho) return [] as WalletRoleBadge[];
    const node = nodeByAddress?.get(activeWho) ?? null;
    const cluster =
      node?.clusterId != null ? (clusterById?.get(node.clusterId) ?? null) : null;
    const clusterNumber =
      node?.clusterId != null
        ? (clusterNumberById?.get(node.clusterId) ?? node.clusterId + 1)
        : null;
    return resolveWalletRoles({
      address: activeWho,
      myWallet: resolvedMyWallet,
      maker,
      node,
      cluster,
      clusterNumber,
      feedMarks: whoFeedMarks,
    });
  }, [
    activeWho,
    nodeByAddress,
    clusterById,
    clusterNumberById,
    resolvedMyWallet,
    maker,
    whoFeedMarks,
  ]);

  const { boughtSum, soldSum } = useMemo(() => {
    let bought = 0;
    let sold = 0;
    for (const trade of rows ?? []) {
      if (trade.buy) bought += trade.usd;
      else sold += trade.usd;
    }
    return { boughtSum: bought, soldSum: sold };
  }, [rows]);

  const maskFilterLabel = maskedOnly
    ? maskedCount > 0
      ? `Showing ${maskedCount} caught masked/spoofed ${maskedCount === 1 ? "trade" : "trades"}. Click to show all`
      : "Showing masked/spoofed trades only. Click to show all"
    : maskedCount > 0
      ? `Filter to ${maskedCount} caught masked/spoofed ${maskedCount === 1 ? "trade" : "trades"}`
      : "Filter masked/spoofed trades";

  const emptyMessage = !hasChart(market)
    ? market?.elsewhere && "No trades to show."
    : activeWho
    ? !focusedTrades
      ? "Loading wallet trades."
      : maskedOnly
        ? hasKindFilter
          ? "No matching masked trades for this wallet."
          : "No masked or spoofed trades detected for this wallet."
        : hasKindFilter
          ? "No matching trades for this wallet."
          : "No trades seen for this wallet."
    : activeFilter === "mine"
      ? !focusedTrades
        ? "Loading wallet trades."
        : maskedOnly
          ? "No masked or spoofed trades from your wallet."
          : hasKindFilter
            ? "No matching trades from your wallet."
            : "No trades from your wallet yet."
      : activeFilter === "dev"
        ? !maker
          ? "Creator wallet unknown."
          : !focusedTrades
            ? "Loading creator trades."
            : maskedOnly
              ? "No masked or spoofed creator trades detected."
              : hasKindFilter
                ? "No matching creator trades."
                : "No creator trades seen."
        : activeFilter === "bundlers"
          ? !safety
            ? "Checking bundlers."
            : maskedOnly
              ? "No masked or spoofed bundler trades detected."
              : hasKindFilter
                ? "No matching bundler trades."
                : "No bundler trades seen."
          : activeFilter === "whales"
            ? maskedOnly
              ? "No masked or spoofed whale trades detected."
              : hasKindFilter
                ? "No matching whale trades."
                : "No $500+ trades yet."
            : maskedOnly
              ? hasKindFilter
                ? "No matching masked or spoofed trades."
                : "No masked or spoofed trades detected yet."
              : hasKindFilter
                ? "No matching trades yet."
                : "No trades yet.";

  return (
    <section
      aria-label="Live trade tape"
      data-inspector-rail="left"
      className="flex h-full min-h-0 w-full flex-col overflow-hidden bg-panel"
    >
      {/* Compact top filter bar + masked toggle + side/size funnel + SOL/USD amount toggle (36px exact height to align with Chart toolbar) */}
      <div className="flex h-[36px] shrink-0 items-center justify-between gap-1 border-b border-white/10 px-1.5">
        <div
          role="group"
          aria-label="Filter live trades"
          className="flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto [scrollbar-width:none]"
        >
          {FILTERS.map(([id, label]) => {
            const disabled = id === "mine" && !myWallet;
            const active = !activeWho && !maskedOnly && activeFilter === id;
            const scopedWhileMasked = !activeWho && maskedOnly && activeFilter === id && id !== "all";
            return (
              <button
                key={id}
                type="button"
                disabled={disabled}
                aria-pressed={active || scopedWhileMasked}
                title={disabled ? "Connect wallet to view your trades" : undefined}
                onClick={() => {
                  setFilter(id);
                  if (activeWho) onWho?.(null);
                  if (id === "all" && maskedOnly) setMaskedOnly(false);
                }}
                className={`relative h-[24px] shrink-0 whitespace-nowrap rounded-[4px] px-[3px] text-[12px] font-semibold tracking-[-0.015em] transition-colors focus-visible:-outline-offset-2 ${
                  active || scopedWhileMasked
                    ? "bg-white/[0.09] text-white"
                    : disabled
                      ? "cursor-not-allowed text-white/40"
                      : "text-white/60 hover:bg-white/[0.07] hover:text-white"
                }`}
              >
                {label}
                {(active || scopedWhileMasked) && (
                  <span aria-hidden className="absolute inset-x-0.5 bottom-0 h-[2px] rounded-full bg-blood" />
                )}
              </button>
            );
          })}
        </div>

        <div className="flex shrink-0 items-center gap-[3px]">
          <button
            type="button"
            onClick={() => setMaskedOnly((only) => !only)}
            aria-pressed={maskedOnly}
            aria-label={maskFilterLabel}
            title={maskFilterLabel}
            className={`group inline-flex h-[22px] shrink-0 items-center justify-center rounded-[5px] border transition-colors focus-visible:-outline-offset-2 ${
              maskedCount > 0 ? "gap-1 px-1" : "w-[22px]"
            } ${
              maskedOnly
                ? "border-[#fbbf24] bg-[#fbbf24] text-[#09090b]"
                : "border-white/12 bg-transparent text-white/65 hover:border-[#fbbf24]/45 hover:bg-[#fbbf24]/[0.08] hover:text-[#fde68a]"
            }`}
          >
            <SpoofMaskMark
              size={13}
              animate={maskedCount > 0 && !maskedOnly}
              className={
                maskedCount === 0 && !maskedOnly
                  ? "opacity-65 transition-opacity group-hover:opacity-100"
                  : undefined
              }
            />
            {maskedCount > 0 && (
              <span
                className={`text-[12px] font-semibold tabular-nums leading-none ${
                  maskedOnly ? "text-[#09090b]" : "text-[#fbbf24]"
                }`}
              >
                {maskedCount}
              </span>
            )}
          </button>

          <button
            type="button"
            onClick={() => setFilterOpen((open) => !open)}
            aria-expanded={filterOpen}
            aria-label={
              hasKindFilter
                ? "Side and size filters active. Toggle filter controls"
                : "Toggle side and size filters"
            }
            title="Filter by side and minimum trade size"
            className={`inline-flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded-[5px] border transition-colors focus-visible:-outline-offset-2 ${
              hasKindFilter || filterOpen
                ? "border-accent/60 bg-[#2b070c] text-accent hover:border-accent"
                : "border-white/12 bg-white/[0.03] text-white/70 hover:border-white/30 hover:text-white"
            }`}
          >
            <Funnel size={11} weight="bold" aria-hidden />
          </button>

          <button
            type="button"
            onClick={() => setUnit((current) => (current === "sol" ? "usd" : "sol"))}
            aria-label={`Showing amounts in ${unit.toUpperCase()}. Switch to ${unit === "sol" ? "USD" : "SOL"}`}
            title={unit === "sol" ? "Showing SOL (click for USD)" : "Showing USD (click for SOL)"}
            className="inline-flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded-[5px] border border-white/12 bg-white/[0.03] text-[12px] font-semibold tabular-nums text-white/80 transition-colors hover:border-accent/60 hover:text-white focus-visible:-outline-offset-2"
          >
            {unit === "sol" ? <SolMark size={11} /> : "$"}
          </button>
        </div>
      </div>

      {/* Active masked-only indicator strip so filtered tape never looks mysteriously sparse */}
      {maskedOnly && !activeWho && (
        <div className="flex h-[26px] shrink-0 items-center justify-between gap-2 border-b border-[#fbbf24]/25 bg-[#fbbf24]/[0.07] px-2 text-[12px]">
          <span className="inline-flex min-w-0 items-center gap-1.5 truncate font-medium text-[#fde68a] tabular-nums">
            <SpoofMaskMark size={13} />
            <span className="truncate">
              Showing {rows?.length ?? 0} masked {(rows?.length ?? 0) === 1 ? "trade" : "trades"}
            </span>
          </span>
          <button
            type="button"
            onClick={() => setMaskedOnly(false)}
            className="shrink-0 font-semibold text-[#fbbf24] transition-colors hover:text-white"
          >
            Clear
          </button>
        </div>
      )}

      {/* Compact inline side & minimum size filter drawer */}
      {filterOpen && (
        <div
          role="region"
          aria-label="Trade side and minimum size filters"
          className="flex h-[32px] shrink-0 items-center justify-between gap-1 border-b border-white/10 bg-[#141417] px-2 py-1"
        >
          <div
            role="group"
            aria-label="Trade side"
            className="flex items-center overflow-hidden rounded-[5px] border border-white/10 bg-white/[0.04]"
          >
            {SIDES.map(([side, label]) => {
              const active = activeKind.side === side;
              const activeTone =
                side === "buys"
                  ? "bg-up/20 text-up"
                  : side === "sells"
                    ? "bg-down/20 text-down"
                    : "bg-white/[0.15] text-white";
              return (
                <button
                  key={side}
                  type="button"
                  onClick={() => setKind({ ...activeKind, side })}
                  aria-pressed={active}
                  className={`h-[22px] px-1.5 text-[12px] font-semibold transition-colors focus-visible:-outline-offset-2 ${
                    active ? activeTone : "text-white/60 hover:text-white"
                  }`}
                >
                  {label}
                </button>
              );
            })}
          </div>

          <span className="relative shrink-0">
            <select
              aria-label="Minimum trade size"
              value={activeKind.least}
              onChange={(event) => setKind({ ...activeKind, least: Number(event.target.value) })}
              className={`h-[22px] cursor-pointer appearance-none rounded-[5px] border pl-2 pr-5 text-[12px] font-semibold tabular-nums transition-colors [color-scheme:dark] focus-visible:-outline-offset-2 ${
                activeKind.least > 0
                  ? "border-accent/60 bg-[#2b070c] text-white hover:border-accent"
                  : "border-white/10 bg-white/[0.04] text-white/75 hover:border-white/25 hover:text-white"
              }`}
            >
              {SIZES.map(([least, label]) => (
                <option key={least} value={least}>
                  {label}
                </option>
              ))}
            </select>
            <CaretDown
              size={10}
              weight="bold"
              aria-hidden
              className="pointer-events-none absolute right-1.5 top-1/2 -translate-y-1/2 text-white/60"
            />
          </span>
        </div>
      )}

      {/* Compact single-row in-place wallet filter strip (hairline chip, zero solid-CTA competition) */}
      {activeWho && (
        <div
          className={`flex h-[30px] shrink-0 items-center justify-between gap-1.5 border-b border-white/10 px-2 text-[12px] tabular-nums ${
            whoTerminal?.isMasked
              ? "bg-[#fbbf24]/[0.06] shadow-[inset_3px_0_0_#fbbf24]"
              : "bg-white/[0.03]"
          }`}
        >
          <div className="flex min-w-0 items-center gap-1.5">
            <WalletTrigger
              address={activeWho}
              feedMarks={whoFeedMarks}
              tradeOrigin={whoTerminal?.origin}
              tradeMasked={whoTerminal?.masked}
              tradeMaskKind={whoTerminal?.maskKind}
              className="inline-flex shrink-0 items-center gap-1"
            >
              {whoTerminal && (
                <TerminalOriginMark
                  origin={whoTerminal.origin}
                  masked={whoTerminal.masked}
                  maskKind={whoTerminal.maskKind}
                  size={14}
                  showSpoofGlyph={whoTerminal.isMasked}
                  disableTooltip
                />
              )}
              <button
                type="button"
                onClick={() => onWho?.(null)}
                aria-label={`Clear wallet filter for ${activeWho}`}
                className="inline-flex h-[20px] shrink-0 items-center gap-1 rounded-[4px] border border-blood/50 bg-blood/15 px-1.5 font-mono text-[12px] font-medium text-bone transition-colors hover:border-blood hover:bg-blood/25 focus-visible:-outline-offset-2"
              >
                <span>{short(activeWho, 3)}</span>
                <X size={10} weight="bold" aria-hidden className="text-white/75" />
              </button>
              {whoRoles.length > 0 && <WalletRoleIcons roles={whoRoles} max={2} size={12} />}
            </WalletTrigger>
            <span className="min-w-0 truncate text-white/60">
              {rows ? (
                <>
                  {rows.length}tx · <span className="font-medium text-up">B {dollars(boughtSum)}</span> ·{" "}
                  <span className="font-medium text-down">S {dollars(soldSum)}</span>
                </>
              ) : (
                "Loading..."
              )}
            </span>
          </div>
          <span className="flex shrink-0 items-center gap-0.5 [&_a]:size-6 [&_a]:rounded-[5px] [&_svg]:size-3">
            <button
              type="button"
              onClick={() => openWalletXRay(activeWho)}
              aria-label={`X-Ray wallet ${activeWho}`}
              title="X-Ray wallet (Blood-first holdings & track)"
              className="grid size-6 shrink-0 place-items-center rounded-[5px] text-white/60 transition-colors hover:bg-white/10 hover:text-accent"
            >
              <Scan size={12} weight="bold" aria-hidden />
            </button>
            <Look at={activeWho} />
          </span>
        </div>
      )}

      {/* Scrollable trade list — freezes while hovered or scrolled down */}
      <div
        ref={box}
        onScroll={(event) => setDown(event.currentTarget.scrollTop > 24)}
        onPointerEnter={(event) => setOver(event.pointerType === "mouse")}
        onPointerLeave={() => setOver(false)}
        className="relative min-h-0 flex-1 basis-0 overflow-y-auto [scrollbar-width:thin]"
      >
        <div
          className={`${COLUMNS} sticky top-0 z-10 h-7 border-b border-white/10 bg-[#161618] text-[12px] font-medium text-white/65`}
        >
          {unit === "sol" ? (
            <span className="inline-flex items-center justify-end gap-1">
              <SolMark size={10} />
              SOL
            </span>
          ) : (
            <span className="text-right">USD</span>
          )}
          <span className="text-right">{supply ? "MC" : "Price"}</span>
          <span className="pl-2">Trader</span>
          <span className="text-right">Age</span>

          {waiting > 0 && (
            <button
              type="button"
              onClick={snapToTop}
              aria-label={`Show ${waiting} new trades`}
              className="absolute right-1.5 top-1/2 z-10 flex h-[22px] -translate-y-1/2 items-center gap-1 rounded-[5px] bg-blood px-1.5 text-[12px] font-semibold tabular-nums text-white shadow-[0_4px_12px_rgba(0,0,0,0.45)] transition-colors hover:bg-[#b51a24]"
            >
              <ArrowUp size={11} weight="bold" /> {waiting} new
            </button>
          )}
        </div>

        <ul>
          {rows
            ? rows.map((trade, i) => {
                const node = nodeByAddress?.get(trade.trader) ?? null;
                const cluster =
                  node?.clusterId != null ? (clusterById?.get(node.clusterId) ?? null) : null;
                const clusterNumber =
                  node?.clusterId != null ? (clusterNumberById?.get(node.clusterId) ?? null) : null;
                const tradeSol =
                  trade.sol !== null && trade.sol !== undefined
                    ? trade.sol
                    : sol && sol > 0
                      ? trade.usd / sol
                      : null;
                const amtText = unit === "sol" ? compactSol(tradeSol) : dollars(trade.usd);
                const wide = Math.min(100, Math.max(2, Math.round((trade.usd / most) * 100)));
                const fresh =
                  !scopeChanged && (i < fold || now - (seen.current.get(trade.id) ?? 0) < NEW_MS);
                return (
                  <TapeRow
                    key={trade.id}
                    trade={trade}
                    amtText={amtText}
                    supply={supply}
                    ageText={age((now - trade.at) / 1000)}
                    wide={wide}
                    fresh={fresh}
                    picked={activeWho === trade.trader}
                    myWallet={resolvedMyWallet}
                    maker={maker}
                    node={node}
                    cluster={cluster}
                    clusterNumber={clusterNumber}
                    onPickTrader={handlePickTrader}
                  />
                );
              })
            : BLANK.map((i) => (
                <li
                  key={i}
                  className={`${COLUMNS} h-[29px] border-b border-white/[0.06] text-[12.5px] text-white/20`}
                >
                  <span>-</span>
                  <span className="text-right">-</span>
                  <span className="pl-2">-</span>
                  <span className="text-right">-</span>
                </li>
              ))}
        </ul>

        {rows && rows.length === 0 && (
          <p className="px-4 py-12 text-center text-[13px] text-white/60">{emptyMessage}</p>
        )}
        <div
          aria-hidden
          className="pointer-events-none sticky inset-x-0 bottom-0 h-5 bg-gradient-to-t from-panel to-transparent"
        />
      </div>
    </section>
  );
}

const TapeRow = memo(function TapeRow({
  trade: { at, buy, marks, maskKind, masked, origin, price: paid, trader, usd },
  amtText,
  supply,
  ageText,
  wide,
  fresh,
  picked,
  myWallet,
  maker,
  node,
  cluster,
  clusterNumber,
  onPickTrader,
}: {
  trade: Trade;
  amtText: string;
  supply: number | null;
  ageText: string;
  wide: number;
  fresh: boolean;
  picked: boolean;
  myWallet: string | null;
  maker: string | null;
  node: ForensicsNode | null;
  cluster: ForensicsCluster | null;
  clusterNumber: number | null;
  onPickTrader: (wallet: string) => void;
}) {
  const tone = buy ? "text-up" : "text-down";
  const mc = supply !== null ? paid * supply : null;
  const roles = useMemo(
    () =>
      resolveWalletRoles({
        address: trader,
        myWallet,
        maker,
        node,
        cluster,
        clusterNumber,
        feedMarks: marks,
        tradeUsd: usd,
      }),
    [trader, myWallet, maker, node, cluster, clusterNumber, marks, usd],
  );

  const isMaskedRow = Boolean(masked);

  return (
    <li
      className={`relative border-b border-white/[0.06] ${fresh ? styles.fresh : ""} ${
        isMaskedRow ? "bg-[#fbbf24]/[0.08] shadow-[inset_3px_0_0_#fbbf24]" : ""
      }`}
      style={
        {
          "--light": buy ? "rgb(70 201 136 / 0.42)" : "rgb(240 69 79 / 0.42)",
        } as React.CSSProperties
      }
    >
      <span
        aria-hidden
        className={`pointer-events-none absolute inset-y-0 left-0 ${buy ? "bg-up/[0.08]" : "bg-down/[0.09]"}`}
        style={{ width: `${wide}%` }}
      />
      <div
        className={`group/row ${COLUMNS} relative h-[29px] text-[12.5px] tabular-nums transition-colors ${
          isMaskedRow ? "hover:bg-[#fbbf24]/[0.07]" : "hover:bg-white/[0.06]"
        }`}
      >
        <span className={`truncate text-right font-semibold ${tone}`}>
          <span className="sr-only">{buy ? "Buy" : "Sell"} </span>
          {amtText}
        </span>
        <span className="truncate text-right text-white/80">
          {mc !== null ? dollars(mc) : <Price of={paid} />}
        </span>
        <WalletTrigger
          address={trader}
          tradeUsd={usd}
          feedMarks={marks}
          tradeOrigin={origin}
          tradeMasked={masked}
          tradeMaskKind={maskKind}
          className="relative flex min-w-0 items-center gap-1 overflow-hidden pl-2"
        >
          {trader === MAYHEM_AGENT && <MayhemMark size={15} className="shrink-0" />}
          <TerminalOriginMark
            origin={origin}
            masked={masked}
            maskKind={maskKind}
            size={15}
            showSpoofGlyph={isMaskedRow}
            disableTooltip
          />
          <button
            type="button"
            onClick={() => onPickTrader(trader)}
            aria-label={
              picked ? `Clear trade filter for ${trader}` : `Filter trades by ${trader}`
            }
            className={`min-w-0 truncate rounded-[4px] py-0.5 text-left font-mono text-[12px] tracking-[-0.015em] transition-colors hover:underline focus-visible:-outline-offset-2 ${
              picked ? "font-semibold text-accent hover:text-white" : "text-white/80 hover:text-white"
            }`}
          >
            {trader === MAYHEM_AGENT ? MAYHEM_NAME : short(trader, 3)}
          </button>
          {roles.length > 0 && <WalletRoleIcons roles={roles} max={2} size={13} />}
          <button
            type="button"
            onClick={(event) => {
              event.stopPropagation();
              openWalletXRay(trader);
            }}
            aria-label={`X-Ray wallet ${trader}`}
            title="X-Ray wallet (Blood-first holdings & track)"
            className="pointer-events-none absolute right-0 top-1/2 grid size-[20px] -translate-y-1/2 place-items-center rounded-[4px] border border-white/15 bg-[#16161a]/95 text-white/75 opacity-0 shadow-[0_2px_6px_rgba(0,0,0,0.65)] transition-opacity hover:border-accent/60 hover:bg-[#2b070c] hover:text-white focus-visible:pointer-events-auto focus-visible:opacity-100 group-hover/row:pointer-events-auto group-hover/row:opacity-100"
          >
            <Scan size={11} weight="bold" aria-hidden />
          </button>
        </WalletTrigger>
        <span
          title={new Date(at).toLocaleString("en-US")}
          className="truncate text-right text-[12px] text-white/60"
        >
          {ageText}
        </span>
      </div>
    </li>
  );
});
