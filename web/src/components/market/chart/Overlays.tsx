"use client";

import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { type Cut, type Own, ownTrades } from "@/lib/candles";
import type { Market } from "@/lib/market";
import type { SafetyReport } from "@/lib/more";
import { createStore } from "@/lib/store";
import { useTrades, useTradesOf } from "@/lib/trades";
import { wallet } from "@/lib/wallet";
import type { ChartLine, ChartMarkEvent, Drawing, MarkRole } from "./draw";

/** Poll interval for historical creator trades; live trades stream fills everything in between. */
const CREATOR_POLL_MS = 30_000;
/** Minimum USD size for whale markers when enabled. */
const WHALE_MIN_USD = 1_000;
/** Maximum slot delta from token birth for classifying early sniper wallets from forensics. */
const SNIPER_MAX_SLOT_DELTA = 12;
const STORAGE_KEY = "blood:chart:overlays";

export type OverlayMarks = Record<MarkRole, boolean>;
export type OverlayLines = {
  myAvgBuy: boolean;
  topHolders: boolean;
  ath: boolean;
};
export type OverlayPrefs = {
  marks: OverlayMarks;
  lines: OverlayLines;
};

export const DEFAULT_OVERLAYS: OverlayPrefs = {
  marks: { dev: true, mine: true, sniper: true, bundler: true, whale: false },
  lines: { myAvgBuy: true, topHolders: true, ath: true },
};

const overlayStore = createStore<OverlayPrefs>(DEFAULT_OVERLAYS);
let hydrated = false;

function readStoredOverlays(): OverlayPrefs | null {
  try {
    const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "null") as Partial<OverlayPrefs> | null;
    if (!raw || typeof raw !== "object") return null;
    return {
      marks: {
        dev: typeof raw.marks?.dev === "boolean" ? raw.marks.dev : DEFAULT_OVERLAYS.marks.dev,
        mine: typeof raw.marks?.mine === "boolean" ? raw.marks.mine : DEFAULT_OVERLAYS.marks.mine,
        sniper: typeof raw.marks?.sniper === "boolean" ? raw.marks.sniper : DEFAULT_OVERLAYS.marks.sniper,
        bundler: typeof raw.marks?.bundler === "boolean" ? raw.marks.bundler : DEFAULT_OVERLAYS.marks.bundler,
        whale: typeof raw.marks?.whale === "boolean" ? raw.marks.whale : DEFAULT_OVERLAYS.marks.whale,
      },
      lines: {
        myAvgBuy: typeof raw.lines?.myAvgBuy === "boolean" ? raw.lines.myAvgBuy : DEFAULT_OVERLAYS.lines.myAvgBuy,
        topHolders: typeof raw.lines?.topHolders === "boolean" ? raw.lines.topHolders : DEFAULT_OVERLAYS.lines.topHolders,
        ath: typeof raw.lines?.ath === "boolean" ? raw.lines.ath : DEFAULT_OVERLAYS.lines.ath,
      },
    };
  } catch {
    return null;
  }
}

function persistOverlays(next: OverlayPrefs) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Storage unavailable; preferences remain active for this session.
  }
}

function updateOverlays(updater: (current: OverlayPrefs) => OverlayPrefs) {
  const next = updater(overlayStore.get());
  overlayStore.set(next);
  persistOverlays(next);
}

export function toggleMarkRole(role: MarkRole) {
  updateOverlays((current) => ({
    ...current,
    marks: { ...current.marks, [role]: !current.marks[role] },
  }));
}

export function setAllMarks(show: boolean) {
  updateOverlays((current) => ({
    ...current,
    marks: show
      ? { ...DEFAULT_OVERLAYS.marks }
      : { dev: false, mine: false, sniper: false, bundler: false, whale: false },
  }));
}

export function toggleLineKind(kind: keyof OverlayLines) {
  updateOverlays((current) => ({
    ...current,
    lines: { ...current.lines, [kind]: !current.lines[kind] },
  }));
}

export function setAllLines(show: boolean) {
  updateOverlays((current) => ({
    ...current,
    lines: { myAvgBuy: show, topHolders: show, ath: show },
  }));
}

/** SSR-safe chart overlay preferences backed by localStorage after hydration. */
export function useOverlayPrefs(): OverlayPrefs {
  const prefs = overlayStore.use();
  useEffect(() => {
    if (hydrated) return;
    hydrated = true;
    const saved = readStoredOverlays();
    if (saved) overlayStore.set(saved);
  }, []);
  return prefs;
}

/** Case-insensitive lookup for live feed trader marks (`dev`, `bundler`, `sniper`, etc.). */
function hasMark(marks: readonly string[] | undefined, target: string): boolean {
  if (!marks?.length) return false;
  for (const mark of marks) {
    if (mark.toLowerCase() === target) return true;
  }
  return false;
}

/** Converts a USD-per-token price into the active chart cut's Y-axis unit. */
function toChartUnit(usdPrice: number | null | undefined, cut: Cut, supply: number | null, sol: number | null): number | null {
  if (usdPrice == null || !Number.isFinite(usdPrice) || usdPrice <= 0) return null;
  let value = usdPrice;
  if (cut.what === "cap") {
    if (supply == null || !Number.isFinite(supply) || supply <= 0) return null;
    value *= supply;
  }
  if (cut.unit === "sol") {
    if (sol == null || !Number.isFinite(sol) || sol <= 0) return null;
    value /= sol;
  }
  return Number.isFinite(value) && value > 0 ? value : null;
}

type OverlaysProps = {
  drawing: Drawing;
  mint: string;
  market: Market | null;
  sol: number | null;
  safety?: SafetyReport | null;
  myAvgBuy?: number | null;
  topHoldersAvgBuy?: number | null;
  topHoldersAvgSell?: number | null;
  prefs: OverlayPrefs;
};

/** Drives chart trade markers (Dev, Mine, Snipers, Bundlers, Whales) and horizontal price lines (Avg Buy/Sell, ATH). */
export function Overlays({
  drawing,
  mint,
  market,
  sol,
  safety,
  myAvgBuy,
  topHoldersAvgBuy,
  topHoldersAvgSell,
  prefs,
}: OverlaysProps) {
  const maker = market?.maker ?? null;
  const supply = market?.supply ?? null;
  const { trades } = useTrades(mint);
  const { address } = wallet.use();
  const myHistory = useTradesOf(mint, prefs.marks.mine ? address : null);
  const [knownDev, setKnownDev] = useState<Own[]>([]);

  // Subscribe only to `cut` and `maxHigh` so crosshair hover moves do not re-render Overlays.
  const cut = useSyncExternalStore(
    drawing.view.subscribe,
    () => drawing.view.get().cut,
    () => null,
  );
  const maxHigh = useSyncExternalStore(
    drawing.view.subscribe,
    () => drawing.view.get().maxHigh,
    () => null,
  );

  const creatorWallets = useMemo(() => {
    const set = new Set<string>();
    if (maker) set.add(maker);
    const nodes = safety?.forensics?.nodes;
    if (nodes) {
      for (const node of nodes) {
        if (node.roles.includes("creator")) set.add(node.address);
      }
    }
    return set;
  }, [maker, safety?.forensics?.nodes]);

  const primaryMaker = useMemo(() => {
    if (maker) return maker;
    const creatorNode = safety?.forensics?.nodes.find((node) => node.roles.includes("creator"));
    return creatorNode?.address ?? null;
  }, [maker, safety?.forensics?.nodes]);

  // Poll historical creator trades when Dev markers are enabled.
  useEffect(() => {
    if (!primaryMaker || !prefs.marks.dev) {
      setKnownDev([]);
      return;
    }
    let gone = false;
    let timer: ReturnType<typeof setTimeout>;
    let had: Own[] = [];
    const round = async () => {
      if (!document.hidden) had = await ownTrades(mint, primaryMaker, had).catch(() => had);
      if (gone) return;
      setKnownDev(had);
      timer = setTimeout(round, CREATOR_POLL_MS);
    };
    void round();
    return () => {
      gone = true;
      clearTimeout(timer);
    };
  }, [mint, primaryMaker, prefs.marks.dev]);

  const bundlerWallets = useMemo(() => {
    const set = new Set<string>();
    const forensics = safety?.forensics;
    if (!forensics) return set;
    const addBundler = (addr: string) => {
      if (!creatorWallets.has(addr)) set.add(addr);
    };
    for (const addr of forensics.block0Bundlers.wallets) addBundler(addr);
    for (const addr of forensics.delayedBundlers.wallets) addBundler(addr);
    for (const addr of forensics.syncWaves?.wallets ?? []) addBundler(addr);
    for (const node of forensics.nodes) {
      if (node.isHub) continue;
      if (
        node.roles.includes("bundler") ||
        node.roles.includes("delayed") ||
        node.roles.includes("sync")
      ) {
        addBundler(node.address);
      }
    }
    for (const cluster of forensics.clusters) {
      if (cluster.kind === "bundle" || cluster.kind === "sync") {
        for (const addr of cluster.wallets) addBundler(addr);
      }
    }
    return set;
  }, [safety?.forensics, creatorWallets]);

  const sniperWallets = useMemo(() => {
    const set = new Set<string>();
    const nodes = safety?.forensics?.nodes;
    if (!nodes) return set;
    for (const node of nodes) {
      if (node.isHub) continue;
      if (creatorWallets.has(node.address) || bundlerWallets.has(node.address)) continue;
      if (node.slotDelta !== null && node.slotDelta >= 0 && node.slotDelta <= SNIPER_MAX_SLOT_DELTA) {
        set.add(node.address);
      }
    }
    return set;
  }, [safety?.forensics?.nodes, creatorWallets, bundlerWallets]);

  const events = useMemo<ChartMarkEvent[]>(() => {
    const out: ChartMarkEvent[] = [];
    const live = trades ?? [];
    const tagged = new Set<string>();

    const isMine = (trader: string): boolean => Boolean(address && trader === address);
    const isDev = (trader: string, marks?: readonly string[]): boolean =>
      creatorWallets.has(trader) || hasMark(marks, "dev") || hasMark(marks, "creator");
    const isBundler = (trader: string, marks?: readonly string[]): boolean =>
      bundlerWallets.has(trader) || hasMark(marks, "bundler") || hasMark(marks, "bundle");
    const isSniper = (trader: string, marks?: readonly string[]): boolean =>
      sniperWallets.has(trader) || hasMark(marks, "sniper");

    // Priority order: mine > dev > bundler > sniper > whale.
    // Deduplicate by trade ID across all roles so a single trade never spawns overlapping icons.
    if (prefs.marks.mine && address) {
      const myMap = new Map<string, Own>();
      for (const trade of myHistory ?? []) {
        myMap.set(trade.id, { id: trade.id, at: trade.at, buy: trade.buy, usd: trade.usd });
      }
      for (const trade of live) {
        if (trade.trader === address) {
          myMap.set(trade.id, { id: trade.id, at: trade.at, buy: trade.buy, usd: trade.usd });
        }
      }
      for (const item of myMap.values()) {
        if (tagged.has(item.id)) continue;
        tagged.add(item.id);
        out.push({ id: item.id, at: item.at, buy: item.buy, usd: item.usd, role: "mine" });
      }
    }

    if (prefs.marks.dev) {
      const devMap = new Map<string, Own>(knownDev.map((one) => [one.id, one]));
      for (const trade of live) {
        if (isDev(trade.trader, trade.marks)) {
          devMap.set(trade.id, { id: trade.id, at: trade.at, buy: trade.buy, usd: trade.usd });
        }
      }
      for (const item of devMap.values()) {
        if (tagged.has(item.id)) continue;
        tagged.add(item.id);
        out.push({ id: item.id, at: item.at, buy: item.buy, usd: item.usd, role: "dev" });
      }
    }

    if (prefs.marks.bundler) {
      for (const trade of live) {
        if (!isBundler(trade.trader, trade.marks)) continue;
        if (tagged.has(trade.id)) continue;
        if (isMine(trade.trader) || isDev(trade.trader, trade.marks)) continue;
        tagged.add(trade.id);
        out.push({ id: trade.id, at: trade.at, buy: trade.buy, usd: trade.usd, role: "bundler" });
      }
    }

    if (prefs.marks.sniper) {
      for (const trade of live) {
        if (!isSniper(trade.trader, trade.marks)) continue;
        if (tagged.has(trade.id)) continue;
        // Never duplicate or reclassify a trade covered by mine, dev, or bundler roles.
        if (isMine(trade.trader) || isDev(trade.trader, trade.marks) || isBundler(trade.trader, trade.marks)) {
          continue;
        }
        tagged.add(trade.id);
        out.push({ id: trade.id, at: trade.at, buy: trade.buy, usd: trade.usd, role: "sniper" });
      }
    }

    if (prefs.marks.whale) {
      for (const trade of live) {
        if (trade.usd < WHALE_MIN_USD) continue;
        // Avoid stacking a redundant whale mark on trades already tagged by a specific active role.
        if (tagged.has(trade.id)) continue;
        if (prefs.marks.mine && isMine(trade.trader)) continue;
        if (prefs.marks.dev && isDev(trade.trader, trade.marks)) continue;
        if (prefs.marks.bundler && isBundler(trade.trader, trade.marks)) continue;
        if (prefs.marks.sniper && isSniper(trade.trader, trade.marks)) continue;
        tagged.add(trade.id);
        out.push({ id: trade.id, at: trade.at, buy: trade.buy, usd: trade.usd, role: "whale" });
      }
    }

    return out;
  }, [trades, knownDev, myHistory, address, creatorWallets, bundlerWallets, sniperWallets, prefs.marks]);

  useEffect(() => {
    drawing.setEvents(events);
  }, [drawing, events]);

  const lines = useMemo<ChartLine[]>(() => {
    if (!cut) return [];
    const next: ChartLine[] = [];

    if (prefs.lines.myAvgBuy) {
      const value = toChartUnit(myAvgBuy, cut, supply, sol);
      if (value !== null) {
        next.push({
          id: "my-avg-buy",
          price: value,
          title: "My Avg Buy",
          color: "#46c988",
          style: "dashed",
        });
      }
    }

    if (prefs.lines.topHolders) {
      const avgBuy = toChartUnit(topHoldersAvgBuy, cut, supply, sol);
      if (avgBuy !== null) {
        next.push({
          id: "top-holders-avg-buy",
          price: avgBuy,
          title: "Top Avg Buy",
          color: "rgba(70, 201, 136, 0.55)",
          style: "dotted",
        });
      }
      const avgSell = toChartUnit(topHoldersAvgSell, cut, supply, sol);
      if (avgSell !== null) {
        next.push({
          id: "top-holders-avg-sell",
          price: avgSell,
          title: "Top Avg Sell",
          color: "rgba(240, 69, 79, 0.55)",
          style: "dotted",
        });
      }
    }

    if (prefs.lines.ath && maxHigh !== null && Number.isFinite(maxHigh) && maxHigh > 0) {
      next.push({
        id: "ath",
        price: maxHigh,
        title: "ATH",
        color: "rgba(247, 244, 243, 0.3)",
        style: "dotted",
      });
    }

    return next;
  }, [cut, maxHigh, myAvgBuy, topHoldersAvgBuy, topHoldersAvgSell, supply, sol, prefs.lines]);

  useEffect(() => {
    drawing.setPriceLines(lines);
  }, [drawing, lines]);

  return null;
}
