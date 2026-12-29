"use client";

import {
  ArrowDown,
  ArrowsDownUp,
  ArrowUp,
  ArrowUpRight,
  Bell,
  BellRinging,
  ChartPieSlice,
  Check,
  Clock,
  Compass,
  Copy,
  Funnel,
  GitBranch,
  Graph,
  Scan,
  ShieldCheck,
  TrendDown,
  TrendUp,
  Wallet,
} from "@phosphor-icons/react";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { elsewhere } from "@/lib/block";
import type { ForensicsCluster, ForensicsNode } from "@/lib/forensics-read";
import { short } from "@/lib/format";
import { useHolders } from "@/lib/holders";
import type { Market } from "@/lib/market";
import { age, amount, dollars, percent } from "@/lib/money";
import type { SafetyReport } from "@/lib/more";
import { useTraders } from "@/lib/traders";
import { summarizeWalletTerminals, type WalletTerminalSummary } from "@/lib/trade-origin";
import { type Trade, useTradesOf } from "@/lib/trades";
import { useWalletTracker } from "@/lib/use-wallet-tracker";
import {
  computeWalletHoverStats,
  resolveWalletRoles,
  type WalletRoleBadge,
  type WalletRoleId,
  type WalletStatsSnapshot,
} from "@/lib/wallet-roles";
import { openWalletXRay, WALLET_XRAY_OPEN_EVENT } from "@/lib/wallet-tracker";
import { SolMark } from "../icons/BrandIcons";
import {
  SpoofedTerminalMark,
  SpoofMaskMark,
  TerminalGlyph,
  TerminalOriginMark,
} from "../icons/TerminalIcons";
import { WalletRoleGlyph, WalletRoleIcons } from "../icons/WalletRoleIcons";
import { Price, useCopy, useNow } from "./parts";

const CARD_WIDTH = 324;
const VIEWPORT_PAD = 12;
const CARD_GAP = 8;
const OPEN_DELAY_MS = 110;
const CLOSE_DELAY_MS = 180;
const ESTIMATED_CARD_HEIGHT = 380;

type DisplayUnit = "sol" | "usd";

interface RectSnapshot {
  left: number;
  right: number;
  top: number;
  bottom: number;
  width: number;
  height: number;
}

interface ActiveWalletState {
  address: string;
  rect: RectSnapshot;
  anchorLeft?: number;
  tradeUsd?: number | null;
  feedMarks?: string[] | null;
  tradeOrigin?: number | null;
  tradeMasked?: number | null;
  tradeMaskKind?: number | null;
}

export interface WalletInspectorContextValue {
  mint: string;
  myWallet: string | null;
  maker: string | null;
  nodeByAddress: ReadonlyMap<string, ForensicsNode>;
  clusterById: ReadonlyMap<number, ForensicsCluster>;
  clusterNumberById: ReadonlyMap<number, number>;
  openWallet: (args: {
    address: string;
    rect: DOMRect;
    anchorLeft?: number;
    tradeUsd?: number | null;
    feedMarks?: string[] | null;
    tradeOrigin?: number | null;
    tradeMasked?: number | null;
    tradeMaskKind?: number | null;
  }) => void;
  scheduleClose: () => void;
}

const WalletInspectorContext = createContext<WalletInspectorContextValue | null>(null);

export function useWalletInspector(): WalletInspectorContextValue | null {
  return useContext(WalletInspectorContext);
}

/**
 * Lightweight hover/focus wrapper that shares one lazy portal card across all terminal tables.
 * Emits zero subscriptions or DOM popovers per row.
 */
export function WalletTrigger({
  address,
  tradeUsd,
  feedMarks,
  tradeOrigin,
  tradeMasked,
  tradeMaskKind,
  className = "",
  children,
}: {
  address: string;
  tradeUsd?: number | null;
  feedMarks?: string[] | null;
  tradeOrigin?: number | null;
  tradeMasked?: number | null;
  tradeMaskKind?: number | null;
  className?: string;
  children: React.ReactNode;
}): React.JSX.Element {
  const inspector = useWalletInspector();
  const triggerRef = useRef<HTMLSpanElement>(null);

  const resolveAnchorLeft = (): number | undefined => {
    const rail = triggerRef.current?.closest<HTMLElement>("[data-inspector-rail]");
    if (rail?.dataset.inspectorRail === "left") {
      return rail.getBoundingClientRect().left;
    }
    return undefined;
  };

  const openFromPointer = (pointerType: string) => {
    if (!inspector || !address) return;
    if (pointerType !== "mouse" && pointerType !== "pen") return;
    const rect = triggerRef.current?.getBoundingClientRect();
    if (!rect || (rect.width === 0 && rect.height === 0)) return;
    inspector.openWallet({
      address,
      rect,
      anchorLeft: resolveAnchorLeft(),
      tradeUsd,
      feedMarks,
      tradeOrigin,
      tradeMasked,
      tradeMaskKind,
    });
  };

  const openFromFocus = (event: React.FocusEvent<HTMLSpanElement>) => {
    if (!inspector || !address) return;
    if (
      event.target instanceof HTMLElement &&
      typeof event.target.matches === "function" &&
      !event.target.matches(":focus-visible")
    ) {
      return;
    }
    const rect = triggerRef.current?.getBoundingClientRect();
    if (!rect || (rect.width === 0 && rect.height === 0)) return;
    inspector.openWallet({
      address,
      rect,
      anchorLeft: resolveAnchorLeft(),
      tradeUsd,
      feedMarks,
      tradeOrigin,
      tradeMasked,
      tradeMaskKind,
    });
  };

  const handleBlur = (event: React.FocusEvent<HTMLSpanElement>) => {
    if (!inspector) return;
    if (event.relatedTarget && triggerRef.current?.contains(event.relatedTarget as Node)) {
      return;
    }
    inspector.scheduleClose();
  };

  return (
    <span
      ref={triggerRef}
      className={className || undefined}
      onPointerEnter={(event) => openFromPointer(event.pointerType)}
      onPointerLeave={(event) => {
        if (event.pointerType === "mouse" || event.pointerType === "pen") {
          inspector?.scheduleClose();
        }
      }}
      onFocus={openFromFocus}
      onBlur={handleBlur}
    >
      {children}
    </span>
  );
}

/**
 * Single-portal provider powering the floating Wallet & Bundle Inspector Hover Card
 * across LiveTape, Trades, Holders, Traders, EarlyBuyers, and ClusterMap.
 */
export function WalletInspectorProvider({
  mint,
  market,
  sol,
  safety,
  trades,
  myWallet,
  onPickWallet,
  onOpenClusters,
  children,
}: {
  mint: string;
  market: Market | null;
  sol: number | null;
  safety: SafetyReport | null;
  trades: Trade[] | null;
  myWallet: string | null;
  onPickWallet: (wallet: string) => void;
  onOpenClusters: () => void;
  children: React.ReactNode;
}): React.JSX.Element {
  const [mounted, setMounted] = useState(false);
  const [active, setActive] = useState<ActiveWalletState | null>(null);
  const [unit, setUnit] = useState<DisplayUnit>("sol");

  const activeRef = useRef<ActiveWalletState | null>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const cardHoveredRef = useRef(false);
  const openTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    setMounted(true);
    return () => {
      clearTimeout(openTimerRef.current);
      clearTimeout(closeTimerRef.current);
    };
  }, []);

  const clearTimers = useCallback(() => {
    clearTimeout(openTimerRef.current);
    clearTimeout(closeTimerRef.current);
    openTimerRef.current = undefined;
    closeTimerRef.current = undefined;
  }, []);

  const closeNow = useCallback(() => {
    clearTimers();
    cardHoveredRef.current = false;
    if (activeRef.current !== null) {
      activeRef.current = null;
      setActive(null);
    }
  }, [clearTimers]);

  // Dismiss when navigating between tokens.
  useEffect(() => {
    closeNow();
  }, [mint, closeNow]);

  const openWallet = useCallback(
    ({
      address,
      rect,
      anchorLeft,
      tradeUsd,
      feedMarks,
      tradeOrigin,
      tradeMasked,
      tradeMaskKind,
    }: {
      address: string;
      rect: DOMRect;
      anchorLeft?: number;
      tradeUsd?: number | null;
      feedMarks?: string[] | null;
      tradeOrigin?: number | null;
      tradeMasked?: number | null;
      tradeMaskKind?: number | null;
    }) => {
      if (!address) return;
      clearTimers();

      const next: ActiveWalletState = {
        address,
        anchorLeft,
        rect: {
          left: rect.left,
          right: rect.right,
          top: rect.top,
          bottom: rect.bottom,
          width: rect.width,
          height: rect.height,
        },
        tradeUsd,
        feedMarks,
        tradeOrigin,
        tradeMasked,
        tradeMaskKind,
      };

      // Switch instantaneously when moving across rows while a card is already open.
      if (activeRef.current !== null) {
        activeRef.current = next;
        setActive(next);
        return;
      }

      openTimerRef.current = setTimeout(() => {
        openTimerRef.current = undefined;
        activeRef.current = next;
        setActive(next);
      }, OPEN_DELAY_MS);
    },
    [clearTimers],
  );

  const scheduleClose = useCallback(() => {
    clearTimeout(openTimerRef.current);
    openTimerRef.current = undefined;
    clearTimeout(closeTimerRef.current);
    closeTimerRef.current = setTimeout(() => {
      closeTimerRef.current = undefined;
      cardHoveredRef.current = false;
      activeRef.current = null;
      setActive(null);
    }, CLOSE_DELAY_MS);
  }, []);

  const handleCardPointerEnter = useCallback(() => {
    cardHoveredRef.current = true;
    clearTimers();
  }, [clearTimers]);

  const handleCardPointerLeave = useCallback(() => {
    cardHoveredRef.current = false;
    scheduleClose();
  }, [scheduleClose]);

  // Dismiss on Escape, viewport resize, or outer scroll when the pointer is not inside the card.
  useEffect(() => {
    if (!active) return;

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") closeNow();
    };

    const onScroll = (event: Event) => {
      const target = event.target;
      if (target instanceof Node && cardRef.current?.contains(target)) return;
      if (!cardHoveredRef.current) {
        closeNow();
        return;
      }
      if (
        target === window ||
        target === document ||
        target === document.documentElement ||
        target === document.body
      ) {
        closeNow();
      }
    };

    const onResize = () => closeNow();

    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onResize);
    window.addEventListener(WALLET_XRAY_OPEN_EVENT, closeNow);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onResize);
      window.removeEventListener(WALLET_XRAY_OPEN_EVENT, closeNow);
    };
  }, [active, closeNow]);

  const { nodeByAddress, clusterById, clusterNumberById } = useMemo(() => {
    const nodes = new Map<string, ForensicsNode>();
    const clusters = new Map<number, ForensicsCluster>();
    const clusterNums = new Map<number, number>();
    const forensics = safety?.forensics;

    if (forensics) {
      for (const node of forensics.nodes) {
        nodes.set(node.address, node);
      }
      const sorted = [...forensics.clusters].sort(
        (a, b) => b.totalPct - a.totalPct || b.count - a.count || a.id - b.id,
      );
      sorted.forEach((cluster, index) => {
        clusters.set(cluster.id, cluster);
        clusterNums.set(cluster.id, index + 1);
      });
    }

    return {
      nodeByAddress: nodes,
      clusterById: clusters,
      clusterNumberById: clusterNums,
    };
  }, [safety]);

  const maker = market?.maker ?? null;

  const contextValue = useMemo<WalletInspectorContextValue>(
    () => ({
      mint,
      myWallet,
      maker,
      nodeByAddress,
      clusterById,
      clusterNumberById,
      openWallet,
      scheduleClose,
    }),
    [mint, myWallet, maker, nodeByAddress, clusterById, clusterNumberById, openWallet, scheduleClose],
  );

  const toggleUnit = useCallback(() => {
    setUnit((current) => (current === "sol" ? "usd" : "sol"));
  }, []);

  return (
    <WalletInspectorContext.Provider value={contextValue}>
      {children}
      {mounted &&
        active &&
        createPortal(
          <FloatingWalletCardShell
            cardRef={cardRef}
            active={active}
            mint={mint}
            market={market}
            sol={sol}
            safety={safety}
            trades={trades}
            myWallet={myWallet}
            maker={maker}
            nodeByAddress={nodeByAddress}
            clusterById={clusterById}
            clusterNumberById={clusterNumberById}
            unit={unit}
            onToggleUnit={toggleUnit}
            onPointerEnter={handleCardPointerEnter}
            onPointerLeave={handleCardPointerLeave}
            onPickWallet={onPickWallet}
            onOpenClusters={onOpenClusters}
            onClose={closeNow}
          />,
          document.body,
        )}
    </WalletInspectorContext.Provider>
  );
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function computeCardPosition(
  rect: RectSnapshot,
  cardWidth: number,
  cardHeight: number,
  anchorLeft?: number,
): { left: number; top: number } {
  if (typeof window === "undefined") {
    return { left: VIEWPORT_PAD, top: VIEWPORT_PAD };
  }

  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const w = Math.min(cardWidth, Math.max(240, vw - VIEWPORT_PAD * 2));
  const h = Math.min(cardHeight, Math.max(160, vh - VIEWPORT_PAD * 2));
  const maxLeft = Math.max(VIEWPORT_PAD, vw - w - VIEWPORT_PAD);
  const maxTop = Math.max(VIEWPORT_PAD, vh - h - VIEWPORT_PAD);

  const centerX = (rect.left + rect.right) * 0.5;
  const centerY = (rect.top + rect.bottom) * 0.5;
  const inRightHalf = centerX > vw * 0.5;
  const inBottomHalf = centerY > vh * 0.5;

  let left: number;
  let top: number;

  if (inRightHalf) {
    // Anchor outside right-side rails (such as LiveTape) so SOL/MC columns stay 100% unobstructed.
    const edgeX = anchorLeft !== undefined ? anchorLeft : rect.left;
    const leftCandidate = edgeX - w - CARD_GAP;
    if (leftCandidate >= VIEWPORT_PAD) {
      left = leftCandidate;
    } else {
      const rightCandidate = rect.right + CARD_GAP;
      left = rightCandidate <= maxLeft ? rightCandidate : rect.right - w;
    }
    top = inBottomHalf ? rect.bottom - h + 12 : rect.top - 12;
  } else {
    left = rect.left < 110 ? VIEWPORT_PAD : rect.left - 8;
    if (inBottomHalf) {
      // Prefer placing above rows in the bottom workbench (Trades, Holders, Traders, EarlyBuyers).
      const aboveTop = rect.top - h - CARD_GAP;
      top = aboveTop >= VIEWPORT_PAD ? aboveTop : rect.bottom + CARD_GAP;
    } else {
      const belowTop = rect.bottom + CARD_GAP;
      top = belowTop + h <= vh - VIEWPORT_PAD ? belowTop : rect.top - h - CARD_GAP;
    }
  }

  return {
    left: Math.round(clamp(left, VIEWPORT_PAD, maxLeft)),
    top: Math.round(clamp(top, VIEWPORT_PAD, maxTop)),
  };
}

function FloatingWalletCardShell({
  cardRef,
  active,
  mint,
  market,
  sol,
  safety,
  trades,
  myWallet,
  maker,
  nodeByAddress,
  clusterById,
  clusterNumberById,
  unit,
  onToggleUnit,
  onPointerEnter,
  onPointerLeave,
  onPickWallet,
  onOpenClusters,
  onClose,
}: {
  cardRef: React.RefObject<HTMLDivElement | null>;
  active: ActiveWalletState;
  mint: string;
  market: Market | null;
  sol: number | null;
  safety: SafetyReport | null;
  trades: Trade[] | null;
  myWallet: string | null;
  maker: string | null;
  nodeByAddress: ReadonlyMap<string, ForensicsNode>;
  clusterById: ReadonlyMap<number, ForensicsCluster>;
  clusterNumberById: ReadonlyMap<number, number>;
  unit: DisplayUnit;
  onToggleUnit: () => void;
  onPointerEnter: () => void;
  onPointerLeave: () => void;
  onPickWallet: (wallet: string) => void;
  onOpenClusters: () => void;
  onClose: () => void;
}): React.JSX.Element {
  const [coords, setCoords] = useState<{ left: number; top: number }>(() =>
    computeCardPosition(active.rect, CARD_WIDTH, ESTIMATED_CARD_HEIGHT, active.anchorLeft),
  );

  useLayoutEffect(() => {
    const el = cardRef.current;
    if (!el) return;

    const reposition = () => {
      const w = el.offsetWidth || CARD_WIDTH;
      const h = el.offsetHeight || ESTIMATED_CARD_HEIGHT;
      const next = computeCardPosition(active.rect, w, h, active.anchorLeft);
      setCoords((prev) =>
        prev.left === next.left && prev.top === next.top ? prev : next,
      );
    };

    reposition();

    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(reposition);
    observer.observe(el);
    return () => observer.disconnect();
  }, [active.rect, active.anchorLeft, active.address, cardRef]);

  return (
    <div
      ref={cardRef}
      role="dialog"
      aria-label={`Wallet inspector for ${short(active.address, 4)}`}
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
      style={{ left: coords.left, top: coords.top }}
      className="fixed z-[70] w-[324px] max-w-[calc(100vw-24px)] max-h-[calc(100dvh-24px)] overflow-y-auto rounded-[11px] border border-white/15 bg-[#101013]/98 text-[12px] text-bone shadow-[0_24px_64px_rgba(0,0,0,0.88),0_0_0_1px_rgba(255,255,255,0.04)] backdrop-blur-md [scrollbar-width:thin]"
    >
      <ActiveWalletCardBody
        key={active.address}
        active={active}
        mint={mint}
        market={market}
        sol={sol}
        safety={safety}
        trades={trades}
        myWallet={myWallet}
        maker={maker}
        nodeByAddress={nodeByAddress}
        clusterById={clusterById}
        clusterNumberById={clusterNumberById}
        unit={unit}
        onToggleUnit={onToggleUnit}
        onPickWallet={onPickWallet}
        onOpenClusters={onOpenClusters}
        onClose={onClose}
      />
    </div>
  );
}

function cleanLabel(label: string | null | undefined, fallbackAddress?: string | null): string | null {
  if (!label) return fallbackAddress ? short(fallbackAddress, 4) : null;
  const trimmed = label.trim();
  if (!trimmed) return fallbackAddress ? short(fallbackAddress, 4) : null;
  return trimmed;
}

function compactSolInline(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return "-";
  if (value === 0) return "0";
  const abs = Math.abs(value);
  const sign = value < 0 ? "-" : "";
  if (abs < 0.001) return `${sign}<0.001`;
  if (abs < 0.1) return `${sign}${Number(abs.toFixed(3))}`;
  if (abs < 10) return `${sign}${Number(abs.toFixed(2))}`;
  if (abs < 1_000) return `${sign}${Number(abs.toFixed(1))}`;
  return `${sign}${amount(abs)}`;
}

function formatPctCompact(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "0";
  if (value < 0.01) return "<0.01";
  if (value < 0.1) return value.toFixed(2);
  if (value < 10) return Number(value.toFixed(2)).toString();
  return Number(value.toFixed(1)).toString();
}

function formatSignedDollars(value: number): string {
  if (!Number.isFinite(value) || Math.abs(value) < 1e-9) return "$0";
  const formatted = dollars(Math.abs(value));
  return value > 0 ? `+${formatted}` : `-${formatted}`;
}

/**
 * Formats SOL amounts with readable subscript zero counts for tiny figures
 * (e.g. 0.0024 -> 0.0₂24, 0.0005 -> 0.0₃5, 1.42 -> 1.42).
 */
function SolAmount({
  value,
  signed = false,
}: {
  value: number | null | undefined;
  signed?: boolean;
}): React.JSX.Element {
  if (value == null || !Number.isFinite(value)) {
    return <span className="text-white/40">-</span>;
  }
  if (Math.abs(value) < 1e-12) {
    return <>0</>;
  }

  const abs = Math.abs(value);
  const prefix = value < 0 ? "-" : signed ? "+" : "";

  if (abs >= 1_000) {
    return (
      <>
        {prefix}
        {amount(abs)}
      </>
    );
  }
  if (abs >= 100) {
    return (
      <>
        {prefix}
        {Number(abs.toFixed(1))}
      </>
    );
  }
  if (abs >= 1) {
    return (
      <>
        {prefix}
        {Number(abs.toFixed(2))}
      </>
    );
  }

  const rounded = Number(abs.toPrecision(3));
  if (rounded >= 0.01) {
    return (
      <>
        {prefix}
        {rounded >= 0.1 ? Number(rounded.toFixed(2)) : Number(rounded.toFixed(3))}
      </>
    );
  }

  const [figures, power] = rounded.toExponential(2).split("e");
  const zeros = -Number(power) - 1;
  const sig = figures.replace(".", "").replace(/0+$/, "");
  const plainDecimal = `${prefix}0.${"0".repeat(Math.max(0, zeros))}${sig}`;

  // Reserve subscript notation strictly for >= 4 leading zeros (< 0.0001) so normal micro-amounts read cleanly.
  if (zeros < 4) {
    return <>{plainDecimal}</>;
  }

  return (
    <span aria-label={plainDecimal}>
      <span aria-hidden="true">
        {prefix}0.0
        <span className="relative top-[0.22em] mx-[0.5px] text-[0.72em] leading-none">{zeros}</span>
        {sig}
      </span>
    </span>
  );
}

const SECONDARY_ROLE_LABELS: Partial<Record<WalletRoleId, string>> = {
  you: "Your wallet",
  dev: "Creator",
  fresh: "Fresh <24h",
  sniper: "Launch sniper",
  insider: "Insider",
  whale: "Whale",
  kol: "Influencer",
  topPnl: "Top trader",
  mixer: "Mixer funded",
  bridge: "Bridge funded",
};

const DEDICATED_DOSSIER_ROLES = new Set<WalletRoleId>([
  "block0",
  "delayed",
  "sync",
  "hidden",
  "hop2",
  "cluster",
]);

/**
 * Mounted ONLY while a wallet card is open so per-wallet trades, holders, and traders hooks
 * never subscribe or poll during idle table browsing.
 */
function ActiveWalletCardBody({
  active,
  mint,
  market,
  sol,
  safety,
  trades,
  myWallet,
  maker,
  nodeByAddress,
  clusterById,
  clusterNumberById,
  unit,
  onToggleUnit,
  onPickWallet,
  onOpenClusters,
  onClose,
}: {
  active: ActiveWalletState;
  mint: string;
  market: Market | null;
  sol: number | null;
  safety: SafetyReport | null;
  trades: Trade[] | null;
  myWallet: string | null;
  maker: string | null;
  nodeByAddress: ReadonlyMap<string, ForensicsNode>;
  clusterById: ReadonlyMap<number, ForensicsCluster>;
  clusterNumberById: ReadonlyMap<number, number>;
  unit: DisplayUnit;
  onToggleUnit: () => void;
  onPickWallet: (wallet: string) => void;
  onOpenClusters: () => void;
  onClose: () => void;
}): React.JSX.Element {
  const { address } = active;
  const now = useNow();
  const [copied, copyAddress] = useCopy(address);
  const { isTracked, track, untrack } = useWalletTracker();
  const [trackNotice, setTrackNotice] = useState<string | null>(null);
  const tracked = isTracked(address);

  const supply = market?.supply && market.supply > 0 ? market.supply : null;
  const walletTrades = useTradesOf(mint, address);
  const holders = useHolders(mint, supply);
  const traders = useTraders(mint);

  const seededTrades = useMemo(
    () => (trades ?? []).filter((trade) => trade.trader === address),
    [trades, address],
  );

  const mergedTrades = useMemo(() => {
    const byId = new Map<string, Trade>();
    const byTx = new Map<string, Trade>();
    for (const trade of seededTrades) {
      byTx.set(trade.tx, trade);
    }
    for (const trade of walletTrades ?? []) {
      const seed = byTx.get(trade.tx);
      if (seed && !trade.origin && !trade.masked && (seed.origin || seed.masked)) {
        byId.set(trade.id, { ...trade, origin: seed.origin, masked: seed.masked, maskKind: seed.maskKind });
      } else {
        byId.set(trade.id, trade);
      }
    }
    for (const trade of seededTrades) {
      const existing = byId.get(trade.id);
      if (!existing) byId.set(trade.id, trade);
      else if (!existing.origin && !existing.masked && (trade.origin || trade.masked)) {
        byId.set(trade.id, { ...existing, origin: trade.origin, masked: trade.masked, maskKind: trade.maskKind });
      }
    }
    return [...byId.values()].sort((a, b) => b.at - a.at);
  }, [walletTrades, seededTrades]);

  const holderRow = useMemo(
    () => holders?.find((row) => row.address === address) ?? null,
    [holders, address],
  );

  const traderRow = useMemo(
    () => traders?.find((row) => row.address === address) ?? null,
    [traders, address],
  );

  const node = nodeByAddress.get(address) ?? null;
  const cluster = node?.clusterId != null ? (clusterById.get(node.clusterId) ?? null) : null;
  const clusterNumber =
    node?.clusterId != null
      ? (clusterNumberById.get(node.clusterId) ?? node.clusterId + 1)
      : null;

  const mergedFeedMarks = useMemo(() => {
    const set = new Set<string>();
    for (const mark of active.feedMarks ?? []) set.add(mark);
    for (const mark of holderRow?.marks ?? []) set.add(mark);
    for (const mark of traderRow?.marks ?? []) set.add(mark);
    for (const trade of mergedTrades) {
      for (const mark of trade.marks ?? []) set.add(mark);
    }
    return set.size > 0 ? [...set] : null;
  }, [active.feedMarks, holderRow?.marks, traderRow?.marks, mergedTrades]);

  const roles = useMemo<WalletRoleBadge[]>(
    () =>
      resolveWalletRoles({
        address,
        myWallet,
        maker,
        node,
        cluster,
        clusterNumber,
        feedMarks: mergedFeedMarks,
        tradeUsd: active.tradeUsd,
      }),
    [address, myWallet, maker, node, cluster, clusterNumber, mergedFeedMarks, active.tradeUsd],
  );

  const stats = useMemo<WalletStatsSnapshot>(
    () =>
      computeWalletHoverStats({
        trades: mergedTrades,
        traderRow,
        holderRow: holderRow
          ? {
              amount: holderRow.amount,
              share: holderRow.share,
              gained: holderRow.gained ?? null,
              sol: holderRow.sol ?? null,
            }
          : null,
        node,
        priceUsd: market?.price ?? null,
        solUsd: sol,
        supply,
      }),
    [mergedTrades, traderRow, holderRow, node, market?.price, sol, supply],
  );

  const terminalSummary = useMemo<WalletTerminalSummary>(() => {
    const fromMerged = summarizeWalletTerminals(mergedTrades);
    const hasActiveSignal = Boolean(active.tradeOrigin || active.tradeMasked);
    if (!hasActiveSignal) return fromMerged;
    const activeNeedsMask =
      Boolean(active.tradeMasked) &&
      !fromMerged.maskEvents.some(
        (evt) => evt.decoy.code === active.tradeMasked && evt.real.code === (active.tradeOrigin ?? evt.real.code),
      );
    if (fromMerged.terminals.length === 0 || activeNeedsMask) {
      const activeSample: Pick<Trade, "origin" | "masked" | "maskKind"> = {
        origin: active.tradeOrigin ?? undefined,
        masked: active.tradeMasked ?? undefined,
        maskKind: active.tradeMaskKind ?? undefined,
      };
      return summarizeWalletTerminals(
        fromMerged.terminals.length === 0 ? [activeSample] : [activeSample, ...mergedTrades],
      );
    }
    return fromMerged;
  }, [mergedTrades, active.tradeOrigin, active.tradeMasked, active.tradeMaskKind]);

  const totalTrades = stats.buys + stats.sells;
  const recentTrades = mergedTrades.slice(0, 4);

  const handleFilterWallet = () => {
    onPickWallet(address);
    onClose();
  };

  const handleOpenClusters = () => {
    onOpenClusters();
    onClose();
  };

  const handleOpenXRay = () => {
    openWalletXRay(address);
    onClose();
  };

  const handleToggleTrack = () => {
    setTrackNotice(null);
    if (tracked) {
      untrack(address);
      return;
    }
    const suggestedLabel = holderRow?.name ?? traderRow?.name ?? undefined;
    const result = track(address, suggestedLabel);
    if (!result.ok && result.reason) {
      setTrackNotice(result.reason);
    }
  };

  return (
    <>
      {/* Section 1: Header */}
      <div className="flex items-center justify-between gap-2 border-b border-white/10 bg-[#141418] px-3 py-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="truncate font-mono text-[12px] font-semibold tracking-tight text-bone">
            {short(address, 4)}
          </span>
          <button
            type="button"
            onClick={copyAddress}
            aria-label={copied ? "Wallet address copied" : `Copy wallet address ${address}`}
            title={copied ? "Copied" : "Copy wallet address"}
            className={`grid size-5 shrink-0 place-items-center rounded-[5px] transition-colors hover:bg-white/10 ${
              copied ? "text-accent" : "text-white/55 hover:text-white"
            }`}
          >
            {copied ? <Check size={12} weight="bold" /> : <Copy size={12} weight="bold" />}
          </button>
          {roles.length > 0 && <WalletRoleIcons roles={roles} max={4} size={14} />}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            onClick={onToggleUnit}
            aria-label={`Display unit: ${unit.toUpperCase()}. Switch to ${unit === "sol" ? "USD" : "SOL"}`}
            title={unit === "sol" ? "Switch amounts to USD" : "Switch amounts to SOL"}
            className="inline-flex h-6 items-center gap-1 rounded-[6px] border border-white/12 bg-white/[0.04] px-1.5 text-[11px] font-semibold text-white/85 transition-colors hover:border-accent/60 hover:text-white"
          >
            {unit === "sol" ? (
              <>
                <SolMark size={11} />
                <span>SOL</span>
              </>
            ) : (
              <span>$ USD</span>
            )}
          </button>
          <span
            title={`${totalTrades} ${totalTrades === 1 ? "trade" : "trades"} on this token`}
            className="inline-flex items-center gap-0.5 text-[11px] font-medium tabular-nums text-white/65"
          >
            <ArrowsDownUp size={11} weight="bold" className="text-white/50" />
            {totalTrades}
          </span>
        </div>
      </div>

      {/* Section 2: On-Chain Forensics & Bundle Dossier */}
      <ForensicsDossier
        safety={safety}
        node={node}
        cluster={cluster}
        clusterNumber={clusterNumber}
        roles={roles}
        terminalSummary={terminalSummary}
        onOpenClusters={handleOpenClusters}
      />

      {/* Section 3: Unified 3x2 Hairline Telemetry Matrix */}
      <TelemetryGrid stats={stats} node={node} unit={unit} now={now} />

      {/* Section 4: Recent Trades Mini-Table */}
      <div className="border-t border-white/10">
        <div className="grid grid-cols-[minmax(0,1fr)_56px_66px_38px] items-center bg-[#141418]/65 px-3 py-1.5 text-[10.5px] font-medium text-white/60">
          <span>Trades</span>
          <span className="text-right">Tokens</span>
          <span className="text-right">{supply ? "MC" : "Price"}</span>
          <span className="text-right">Age</span>
        </div>

        {recentTrades.length > 0 ? (
          <ul className="divide-y divide-white/[0.05]">
            {recentTrades.map((trade) => {
              const tradeSol =
                trade.sol !== null && trade.sol !== undefined
                  ? trade.sol
                  : sol && sol > 0
                    ? trade.usd / sol
                    : null;
              const mc = supply !== null ? trade.price * supply : null;
              const tone = trade.buy ? "text-up" : "text-down";

              return (
                <li
                  key={trade.id}
                  className={`relative grid h-[24px] grid-cols-[minmax(0,1fr)_56px_66px_38px] items-center px-3 text-[11.5px] tabular-nums transition-colors hover:bg-white/[0.04] ${
                    trade.masked ? "bg-[#fbbf24]/[0.05]" : ""
                  }`}
                >
                  <span
                    aria-hidden
                    className={`absolute inset-y-0 left-0 w-[2px] ${
                      trade.buy ? "bg-up" : "bg-down"
                    }`}
                  />
                  <span className={`inline-flex min-w-0 items-center gap-1.5 truncate font-semibold ${tone}`}>
                    <span className="sr-only">{trade.buy ? "Buy" : "Sell"} </span>
                    {Boolean(trade.origin || trade.masked) && (
                      <TerminalOriginMark
                        origin={trade.origin}
                        masked={trade.masked}
                        maskKind={trade.maskKind}
                        size={13}
                        showSpoofGlyph={Boolean(trade.masked)}
                        disableTooltip
                      />
                    )}
                    {unit === "sol" && tradeSol !== null ? (
                      <span className="inline-flex items-center gap-0.5">
                        <SolMark size={9.5} monochrome className="opacity-60" />
                        <SolAmount value={tradeSol} />
                      </span>
                    ) : (
                      dollars(trade.usd)
                    )}
                  </span>
                  <span className="truncate text-right text-[11px] text-white/60">
                    {amount(trade.amount)}
                  </span>
                  <span className="truncate text-right text-bone">
                    {mc !== null ? dollars(mc) : <Price of={trade.price} />}
                  </span>
                  <span className="text-right text-[11px] text-white/60">
                    {age((now - trade.at) / 1000)}
                  </span>
                </li>
              );
            })}
          </ul>
        ) : walletTrades === null && seededTrades.length === 0 ? (
          <div className="px-3 py-2.5 text-center text-[11px] text-white/60">
            Loading wallet trades…
          </div>
        ) : (
          <div className="px-3 py-2.5 text-center text-[11px] text-white/60">
            No on-chain trades recorded
          </div>
        )}
      </div>

      {/* Section 5: Compact Action Footer */}
      {trackNotice && (
        <div className="border-t border-white/10 bg-[#2b070c]/85 px-3 py-1 text-[11px] text-accent">
          {trackNotice}
        </div>
      )}
      <div className="flex items-center justify-between gap-2 border-t border-white/10 bg-[#131316] px-2.5 py-1.5">
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={handleOpenXRay}
            title="X-Ray wallet (0-RPC holdings & signatures)"
            aria-label={`X-Ray wallet ${address}`}
            className="inline-flex h-7 items-center gap-1 rounded-[6px] border border-white/14 bg-white/[0.04] px-2 text-[11px] font-semibold text-bone transition-colors hover:border-accent/60 hover:bg-[#2b070c] hover:text-white"
          >
            <Scan size={13} weight="bold" aria-hidden />
            <span>X-Ray</span>
          </button>
          <button
            type="button"
            onClick={handleToggleTrack}
            aria-pressed={tracked}
            title={tracked ? "Tracking live activity (click to untrack)" : "Track wallet live"}
            aria-label={tracked ? `Untrack wallet ${address}` : `Track wallet ${address}`}
            className={`grid size-7 place-items-center rounded-[6px] border transition-colors ${
              tracked
                ? "border-accent/60 bg-[#2b070c] text-accent hover:border-accent hover:text-white"
                : "border-white/10 bg-white/[0.03] text-white/75 hover:border-accent/50 hover:bg-[#2b070c] hover:text-white"
            }`}
          >
            {tracked ? (
              <BellRinging size={14} weight="fill" aria-hidden />
            ) : (
              <Bell size={14} weight="bold" aria-hidden />
            )}
          </button>
          <button
            type="button"
            onClick={handleFilterWallet}
            title="Filter trades by this wallet"
            aria-label="Filter trades by this wallet"
            className="grid size-7 place-items-center rounded-[6px] border border-white/10 bg-white/[0.03] text-white/75 transition-colors hover:border-accent/50 hover:bg-[#2b070c] hover:text-white"
          >
            <Funnel size={14} weight="bold" />
          </button>
          <button
            type="button"
            onClick={handleOpenClusters}
            title="Inspect in Cluster Map"
            aria-label="Inspect in Cluster Map"
            className="grid size-7 place-items-center rounded-[6px] border border-white/10 bg-white/[0.03] text-white/75 transition-colors hover:border-accent/50 hover:bg-[#2b070c] hover:text-white"
          >
            <Graph size={14} weight="bold" />
          </button>
          <a
            href={elsewhere("address", address)}
            target="_blank"
            rel="noreferrer nofollow"
            title="Open in Blood Explorer"
            aria-label="Open in Blood Explorer"
            className="grid size-7 place-items-center rounded-[6px] border border-white/10 bg-white/[0.03] text-white/75 transition-colors hover:border-accent/50 hover:bg-[#2b070c] hover:text-white"
          >
            <Compass size={14} weight="bold" />
          </a>
        </div>

        {stats.solBalance !== null ? (
          <span className="truncate inline-flex items-center gap-1 text-[11px] tabular-nums text-white/60">
            <SolMark size={10} monochrome className="shrink-0 text-white/55" />
            <span className="truncate">{compactSolInline(stats.solBalance)} SOL</span>
          </span>
        ) : (
          <span className="truncate text-[10.5px] text-white/55">Click to filter</span>
        )}
      </div>
    </>
  );
}

function ForensicsDossier({
  safety,
  node,
  cluster,
  clusterNumber,
  roles,
  terminalSummary,
  onOpenClusters,
}: {
  safety: SafetyReport | null;
  node: ForensicsNode | null;
  cluster: ForensicsCluster | null;
  clusterNumber: number | null;
  roles: readonly WalletRoleBadge[];
  terminalSummary: WalletTerminalSummary;
  onOpenClusters: () => void;
}): React.JSX.Element {
  const roleSet = new Set(roles.map((r) => r.id));
  const hasBlock0 = roleSet.has("block0");
  const hasDelayed = roleSet.has("delayed");
  const hasSync = roleSet.has("sync");
  const hasHidden = roleSet.has("hidden");
  const hasHop2 = roleSet.has("hop2");
  const hasCluster = cluster !== null || clusterNumber !== null || node?.clusterId != null;

  const funderDisplay = node?.funder
    ? cleanLabel(node.funderLabel, node.funder)
    : cleanLabel(node?.funderLabel, null);
  const grandparentDisplay = node?.grandparent
    ? cleanLabel(node.grandparentLabel, node.grandparent)
    : cleanLabel(node?.grandparentLabel, null);
  const hasFunder = Boolean(funderDisplay);
  const hasTerminals = terminalSummary.terminals.length > 0;
  const hasMasking = terminalSummary.maskEvents.length > 0;

  const secondaryRoles = roles.filter((badge) => {
    if (DEDICATED_DOSSIER_ROLES.has(badge.id)) return false;
    // Avoid repeating mixer/bridge when the funding provenance line already names the source.
    if (hasFunder && (badge.id === "mixer" || badge.id === "bridge")) return false;
    return true;
  });

  const hasSignals =
    hasBlock0 ||
    hasDelayed ||
    hasSync ||
    hasHidden ||
    hasHop2 ||
    hasCluster ||
    hasFunder ||
    hasTerminals ||
    hasMasking ||
    secondaryRoles.length > 0;

  if (!hasSignals) {
    return (
      <div className="flex items-center gap-1.5 border-b border-white/10 bg-[#141417] px-3 py-2 text-[11.5px] text-white/60">
        <ShieldCheck size={13} weight="bold" className="shrink-0 text-up" />
        <span>
          {safety === null
            ? "Scanning on-chain bundle & cluster links…"
            : "No bundle or cluster links detected"}
        </span>
      </div>
    );
  }

  const clusterEvidence = cluster?.evidence?.trim() || null;

  const hasNonTerminalSignals =
    hasBlock0 ||
    hasDelayed ||
    hasSync ||
    hasHidden ||
    hasHop2 ||
    hasCluster ||
    hasFunder ||
    secondaryRoles.length > 0;

  return (
    <div className="space-y-1.5 border-b border-white/10 bg-[#131317] px-2.5 py-2 text-[11.5px] leading-snug">
      {/* Anti-Masking / Terminal Spoofing Exposure — unmistakable high-impact forensic alert inset */}
      {hasMasking &&
        terminalSummary.maskEvents.slice(0, 2).map((evt) => (
          <div
            key={`${evt.real.code}-${evt.decoy.code}-${evt.maskKind}`}
            className="rounded-[8px] border border-[#fbbf24]/45 bg-gradient-to-r from-[#fbbf24]/[0.13] via-[#fbbf24]/[0.07] to-[#ff2d46]/[0.06] px-2.5 py-2"
          >
            <div className="flex items-center gap-1.5">
              <SpoofMaskMark size={17} animate />
              <span className="text-[11.5px] font-semibold tracking-normal text-[#fbbf24]">
                Masking caught
              </span>
              {evt.count > 1 && (
                <span className="ml-auto shrink-0 tabular-nums text-[10.5px] font-semibold text-[#fbbf24]/85">
                  ×{evt.count}
                </span>
              )}
            </div>
            <div className="mt-1.5 flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-[11.5px]">
              <span className="inline-flex min-w-0 items-center gap-1">
                <span className="text-[10.5px] text-white/55">Real</span>
                <TerminalGlyph code={evt.real.code} masked size={15} />
                <span className="truncate font-semibold text-bone">{evt.real.name}</span>
              </span>
              <span aria-hidden className="text-[#fbbf24]/70">
                →
              </span>
              <span className="inline-flex min-w-0 items-center gap-1">
                <span className="text-[10.5px] text-white/55">Faking</span>
                <SpoofedTerminalMark decoyCode={evt.decoy.code} size={15} />
                <span className="truncate font-semibold text-[#fbbf24]">{evt.decoy.shortName}</span>
              </span>
            </div>
            <p className="mt-1.5 text-[10.5px] leading-snug text-white/80">{evt.proof}</p>
          </div>
        ))}

      {/* Verified Executing Trading Terminal(s) — slim single-line execution strip */}
      {hasTerminals && !hasMasking && (
        <div className="flex items-center justify-between gap-2 rounded-[6px] border border-white/[0.08] bg-white/[0.025] px-2 py-1">
          <span className="shrink-0 text-[10.5px] font-medium text-white/55">Terminal</span>
          <div className="flex min-w-0 flex-wrap items-center justify-end gap-x-2.5 gap-y-1">
            {terminalSummary.terminals.slice(0, 3).map(({ terminal, count }) => (
              <span
                key={terminal.code}
                className="inline-flex min-w-0 items-center gap-1.5 text-[12px] font-semibold"
                style={{ color: terminal.color }}
              >
                <TerminalGlyph code={terminal.code} size={15} />
                <span className="truncate">{terminal.name}</span>
                {terminalSummary.terminals.length > 1 && (
                  <span className="shrink-0 text-[10.5px] font-medium tabular-nums text-white/50">
                    ×{count}
                  </span>
                )}
              </span>
            ))}
          </div>
        </div>
      )}

      {!hasNonTerminalSignals && !hasMasking && !hasTerminals && (
        <div className="flex items-center gap-1.5 px-0.5 text-[11.5px] text-white/60">
          <ShieldCheck size={13} weight="bold" className="shrink-0 text-up" />
          <span>No bundle or cluster links detected</span>
        </div>
      )}
      {/* Bundle / Launch Entry Provenance */}
      {hasBlock0 && (
        <div className="flex items-center gap-1.5 font-medium text-[#ff5c39]">
          <WalletRoleGlyph role="block0" size={13} />
          <span className="truncate">Block-0 Launch Bundle · Slot +0</span>
        </div>
      )}

      {!hasBlock0 && hasDelayed && (
        <div className="flex items-center gap-1.5 font-medium text-[#f59e0b]">
          <WalletRoleGlyph role="delayed" size={13} />
          <span className="truncate">
            Delayed Bundle ·{" "}
            {node?.slotDelta != null
              ? `+${node.slotDelta} ${node.slotDelta === 1 ? "slot" : "slots"}`
              : "Launch wave"}
          </span>
        </div>
      )}

      {!hasBlock0 && !hasDelayed && hasSync && (
        <div className="flex items-center gap-1.5 font-medium text-[#fb923c]">
          <WalletRoleGlyph role="sync" size={13} />
          <span className="truncate">
            Sync Buy Wave
            {node?.slotDelta != null ? ` · +${node.slotDelta} slots` : ""}
          </span>
        </div>
      )}

      {/* Hidden Transfer Split */}
      {hasHidden && (
        <div className="flex items-center gap-1.5 font-medium text-[#fb923c]">
          <WalletRoleGlyph role="hidden" size={13} />
          <span className="truncate">
            Zero-buy transfer split
            {node && node.receivedPct > 0
              ? ` · ${formatPctCompact(node.receivedPct)}% supply received`
              : ""}
          </span>
        </div>
      )}

      {/* Cabal / Cluster Row (Clickable -> opens Cluster Map) */}
      {(hasCluster || hasHop2) && (
        <button
          type="button"
          onClick={onOpenClusters}
          className="group -mx-1 flex w-[calc(100%+8px)] flex-col items-start rounded-[6px] px-1 py-0.5 text-left transition-colors hover:bg-white/[0.06]"
        >
          <span
            className={`flex w-full items-center gap-1.5 font-medium ${
              hasHop2 ? "text-[#ff4d5a]" : "text-[#f59e0b]"
            }`}
          >
            <WalletRoleGlyph role={hasHop2 ? "hop2" : "cluster"} size={13} />
            <span className="min-w-0 truncate tabular-nums">
              {cluster && clusterNumber !== null
                ? `Cluster #${clusterNumber} · ${cluster.count}w · ${formatPctCompact(cluster.totalPct)}% cabal`
                : clusterNumber !== null
                  ? `Cluster #${clusterNumber} · Linked cabal`
                  : hasHop2
                    ? `2-Hop Sybil Tree${grandparentDisplay ? ` · via ${grandparentDisplay}` : ""}`
                    : "Linked wallet cluster"}
            </span>
            <ArrowUpRight
              size={11}
              weight="bold"
              className="ml-auto shrink-0 text-white/35 transition-colors group-hover:text-white/80"
            />
          </span>
          {clusterEvidence && (
            <span className="mt-0.5 block w-full truncate pl-[19px] text-[10.5px] text-white/50">
              {clusterEvidence}
            </span>
          )}
        </button>
      )}

      {/* 1-Hop & 2-Hop Funding Provenance */}
      {hasFunder && (
        <div className="flex min-w-0 items-center gap-1.5 text-[11px] text-white/70">
          {node?.funderKind === "mixer" || node?.grandparentKind === "mixer" ? (
            <WalletRoleGlyph role="mixer" size={12} />
          ) : node?.funderKind === "bridge" || node?.grandparentKind === "bridge" ? (
            <WalletRoleGlyph role="bridge" size={12} />
          ) : (
            <GitBranch size={12} weight="bold" className="shrink-0 text-white/45" />
          )}
          <span className="min-w-0 truncate tabular-nums">
            Funded by <span className="font-medium text-bone">{funderDisplay}</span>
            {node?.fundedSol != null && node.fundedSol > 0
              ? ` (${compactSolInline(node.fundedSol)} SOL)`
              : ""}
            {grandparentDisplay && (
              <>
                {" "}
                ←{" "}
                <span
                  className={`font-medium ${
                    node?.grandparentKind === "cex" ? "text-bone" : "text-accent"
                  }`}
                >
                  {grandparentDisplay}
                </span>
              </>
            )}
          </span>
        </div>
      )}

      {/* Remaining Secondary Role Indicators (bare inline icon + short label, zero pills) */}
      {secondaryRoles.length > 0 && (
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 pt-0.5 text-[11px]">
          {secondaryRoles.map((badge) => (
            <span
              key={badge.id}
              className="inline-flex items-center gap-1 font-medium"
              style={{ color: badge.color }}
            >
              <WalletRoleGlyph role={badge.id} size={12} />
              <span>{SECONDARY_ROLE_LABELS[badge.id] ?? badge.label}</span>
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

function TelemetryGrid({
  stats,
  node,
  unit,
  now,
}: {
  stats: WalletStatsSnapshot;
  node: ForensicsNode | null;
  unit: DisplayUnit;
  now: number;
}): React.JSX.Element {
  const pnlVal = unit === "sol" ? stats.pnlSol : stats.pnlUsd;
  const pnlFlat = pnlVal !== null && Math.abs(pnlVal) < 1e-9;
  const pnlTone =
    pnlVal === null
      ? "text-white/55"
      : pnlFlat
        ? "text-white/70"
        : pnlVal > 0
          ? "text-up"
          : "text-down";

  const hasHolding = stats.holdingTokens > 1e-6;
  const remainingPct =
    stats.remainingRatio !== null ? Math.round(stats.remainingRatio * 100) : null;
  const barWidth = stats.soldAll
    ? 0
    : remainingPct !== null
      ? remainingPct
      : hasHolding
        ? 100
        : 0;
  const barColor = stats.soldAll
    ? "bg-down"
    : stats.buys === 0 && hasHolding
      ? "bg-[#fb923c]"
      : barWidth >= 50
        ? "bg-up"
        : "bg-[#f59e0b]";

  const holdsTextTone = stats.soldAll
    ? "text-down"
    : remainingPct !== null && stats.buys > 0
      ? remainingPct >= 50
        ? "text-up"
        : "text-bone"
      : hasHolding
        ? "text-[#fb923c]"
        : "text-white/55";

  const cellClass =
    "flex min-w-0 flex-col items-center justify-center bg-[#151519] px-2 py-2 text-center tabular-nums";

  return (
    <div className="p-2.5">
      <div className="grid grid-cols-3 gap-px overflow-hidden rounded-[8px] border border-white/10 bg-white/[0.08]">
        {/* 1. Bought */}
        <div className={cellClass}>
          <span className="inline-flex max-w-full items-center justify-center gap-1 truncate text-[12px] font-semibold text-up">
            <ArrowDown size={10} weight="bold" className="shrink-0" />
            {unit === "sol" ? <SolAmount value={stats.boughtSol} /> : dollars(stats.boughtUsd)}
          </span>
          <span className="mt-0.5 max-w-full truncate text-[10.5px] text-white/60">
            {stats.buys} {stats.buys === 1 ? "Buy" : "Buys"}
          </span>
        </div>

        {/* 2. Sold */}
        <div className={cellClass}>
          <span className="inline-flex max-w-full items-center justify-center gap-1 truncate text-[12px] font-semibold text-down">
            <ArrowUp size={10} weight="bold" className="shrink-0" />
            {unit === "sol" ? <SolAmount value={stats.soldSol} /> : dollars(stats.soldUsd)}
          </span>
          <span className="mt-0.5 max-w-full truncate text-[10.5px] text-white/60">
            {stats.sells} {stats.sells === 1 ? "Sell" : "Sells"}
          </span>
        </div>

        {/* 3. PnL */}
        <div className={cellClass}>
          <span
            className={`inline-flex max-w-full items-center justify-center gap-1 truncate text-[12px] font-semibold ${pnlTone}`}
          >
            {pnlVal === null ? (
              <span>-</span>
            ) : (
              <>
                {pnlVal >= 0 ? (
                  <TrendUp size={11} weight="bold" className="shrink-0" />
                ) : (
                  <TrendDown size={11} weight="bold" className="shrink-0" />
                )}
                {unit === "sol" ? (
                  <SolAmount value={pnlVal} signed />
                ) : (
                  formatSignedDollars(pnlVal)
                )}
              </>
            )}
          </span>
          <span className="mt-0.5 max-w-full truncate text-[10.5px] text-white/60">
            {pnlVal === null
              ? hasHolding
                ? "Transfer"
                : "PnL"
              : `PnL${stats.pnlPct !== null ? ` ${percent(stats.pnlPct)}` : ""}`}
          </span>
        </div>

        {/* 4. Wallet / Holding Balance */}
        <div className={cellClass}>
          <span className="inline-flex max-w-full items-center justify-center gap-1 truncate text-[12px] font-semibold text-bone">
            <Wallet size={11} weight="bold" className="shrink-0 text-white/60" />
            {!hasHolding ? (
              <span className="text-white/55">0</span>
            ) : unit === "sol" && stats.holdingSol !== null ? (
              <SolAmount value={stats.holdingSol} />
            ) : stats.holdingUsd !== null ? (
              dollars(stats.holdingUsd)
            ) : (
              amount(stats.holdingTokens)
            )}
          </span>
          <span className="mt-0.5 max-w-full truncate text-[10.5px] text-white/60">
            {stats.holdingPct !== null
              ? `${formatPctCompact(stats.holdingPct)}% (${amount(stats.holdingTokens)})`
              : hasHolding
                ? amount(stats.holdingTokens)
                : "0% (0)"}
          </span>
        </div>

        {/* 5. Holds Status with inset retention progress bar */}
        <div className={cellClass}>
          <span
            className={`inline-flex max-w-full items-center justify-center gap-1 truncate text-[12px] font-semibold ${holdsTextTone}`}
          >
            <ChartPieSlice size={11} weight="bold" className="shrink-0" />
            {stats.soldAll
              ? "Sold all"
              : remainingPct !== null && stats.buys > 0
                ? `${remainingPct}% left`
                : hasHolding
                  ? "Holding"
                  : "-"}
          </span>
          <span className="mt-0.5 max-w-full truncate text-[10.5px] text-white/60">Holds</span>
          {barWidth > 0 && (
            <span
              aria-hidden
              className="mt-1 block h-[3px] w-full max-w-[64px] overflow-hidden rounded-full bg-white/10"
            >
              <span
                className={`block h-full rounded-full transition-[width] duration-300 ${barColor}`}
                style={{ width: `max(4px, ${clamp(barWidth, 0, 100)}%)` }}
              />
            </span>
          )}
        </div>

        {/* 6. Holder Since / Entry Slot */}
        <div className={cellClass}>
          <span className="inline-flex max-w-full items-center justify-center gap-1 truncate text-[12px] font-semibold text-bone">
            <Clock size={11} weight="bold" className="shrink-0 text-white/60" />
            {stats.holderSinceMs !== null ? (
              age((now - stats.holderSinceMs) / 1000)
            ) : node?.slotDelta != null ? (
              `Slot +${node.slotDelta}`
            ) : (
              <span className="text-white/55">-</span>
            )}
          </span>
          <span className="mt-0.5 max-w-full truncate text-[10.5px] text-white/60">
            {stats.holderSinceMs !== null
              ? "Holder Since"
              : node?.slotDelta != null
                ? "Entry Slot"
                : "Holder Since"}
          </span>
        </div>
      </div>
    </div>
  );
}
