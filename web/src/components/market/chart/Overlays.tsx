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

  // Poll historical creator trades when Dev markers are enabled.
  useEffect(() => {
    if (!maker || !prefs.marks.dev) {
      setKnownDev([]);
      return;
    }
    let gone = false;
    let timer: ReturnType<typeof setTimeout>;
    let had: Own[] = [];
    const round = async () => {
      if (!document.hidden) had = await ownTrades(mint, maker, had).catch(() => had);
      if (gone) return;
      setKnownDev(had);
      timer = setTimeout(round, CREATOR_POLL_MS);
    };
    void round();
    return () => {
      gone = true;
      clearTimeout(timer);
    };
  }, [mint, maker, prefs.marks.dev]);

  const bundlerWallets = useMemo(() => {
    const set = new Set<string>();
    const forensics = safety?.forensics;
    if (!forensics) return set;
    for (const addr of forensics.block0Bundlers.wallets) set.add(addr);
    for (const addr of forensics.delayedBundlers.wallets) set.add(addr);
    return set;
  }, [safety?.forensics]);

  const sniperWallets = useMemo(() => {
    const set = new Set<string>();
    const nodes = safety?.forensics?.nodes;
    if (!nodes) return set;
    for (const node of nodes) {
      if (node.isHub) continue;
      if (node.slotDelta !== null && node.slotDelta <= SNIPER_MAX_SLOT_DELTA) {
        set.add(node.address);
      }
    }
    return set;
  }, [safety?.forensics?.nodes]);

  const events = useMemo<ChartMarkEvent[]>(() => {
    const out: ChartMarkEvent[] = [];
    const live = trades ?? [];
    const tagged = new Set<string>();

    if (prefs.marks.dev && maker) {
      const devMap = new Map<string, Own>(knownDev.map((one) => [one.id, one]));
      for (const trade of live) {
        if (trade.trader === maker) {
          devMap.set(trade.id, { id: trade.id, at: trade.at, buy: trade.buy, usd: trade.usd });
        }
      }
      for (const item of devMap.values()) {
        tagged.add(item.id);
        out.push({ id: item.id, at: item.at, buy: item.buy, usd: item.usd, role: "dev" });
      }
    }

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
        tagged.add(item.id);
        out.push({ id: item.id, at: item.at, buy: item.buy, usd: item.usd, role: "mine" });
      }
    }

    if (prefs.marks.bundler && bundlerWallets.size > 0) {
      for (const trade of live) {
        if (!bundlerWallets.has(trade.trader)) continue;
        if (tagged.has(trade.id)) continue;
        tagged.add(trade.id);
        out.push({ id: trade.id, at: trade.at, buy: trade.buy, usd: trade.usd, role: "bundler" });
      }
    }

    if (prefs.marks.sniper) {
      for (const trade of live) {
        const isSniper = sniperWallets.has(trade.trader) || trade.marks?.includes("sniper") === true;
        if (!isSniper) continue;
        // Never duplicate a trade already covered by dev, mine, or bundler roles.
        if (tagged.has(trade.id)) continue;
        if (maker && trade.trader === maker) continue;
        if (address && trade.trader === address) continue;
        if (bundlerWallets.has(trade.trader)) continue;
        tagged.add(trade.id);
        out.push({ id: trade.id, at: trade.at, buy: trade.buy, usd: trade.usd, role: "sniper" });
      }
    }

    if (prefs.marks.whale) {
      for (const trade of live) {
        if (trade.usd < WHALE_MIN_USD) continue;
        // Avoid stacking a redundant whale mark on trades already tagged by a specific active role.
        if (tagged.has(trade.id)) continue;
        if (prefs.marks.dev && maker && trade.trader === maker) continue;
        if (prefs.marks.mine && address && trade.trader === address) continue;
        if (prefs.marks.bundler && bundlerWallets.has(trade.trader)) continue;
        if (prefs.marks.sniper && (sniperWallets.has(trade.trader) || trade.marks?.includes("sniper"))) continue;
        out.push({ id: trade.id, at: trade.at, buy: trade.buy, usd: trade.usd, role: "whale" });
      }
    }

    return out;
  }, [trades, knownDev, myHistory, maker, address, bundlerWallets, sniperWallets, prefs.marks]);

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
