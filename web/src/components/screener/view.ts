"use client";

import { useSearchParams } from "next/navigation";
import { useCallback, useMemo } from "react";
import { PADS } from "@/lib/launch";
import { FRAMES, type Frame } from "@/lib/market";

// Which part of the table somebody looks at: tab, time frame, order and filters. All of it stands in the address of the page.

export const TABS = [["new", "New"], ["active", "Most active"], ["gainers", "Gainers"], ["volume", "Top volume"], ["bonding", "About to bond"], ["bonded", "Bonded"], ["trending", "Trending"], ["watchlist", "Watchlist"]] as const;
export type Tab = (typeof TABS)[number][0];
/** Whether a tab has only coins that our node saw being made, and the columns that it fills. */
export const isOurs = (tab: Tab) => tab !== "trending" && tab !== "watchlist";

export const SORTS = ["age", "beats", "named", "price", "txs", "volume", "net", "traders", ...FRAMES, "liquidity", "cap", "holders", "top", "dev", "curve"] as const;
export type Sort = (typeof SORTS)[number];

export const RANGES = ["cap", "liquidity", "volume", "txs", "holders", "age"] as const;
/** Ages are minutes, money is dollars. */
export type Range = (typeof RANGES)[number];
export type Bounds = readonly [least: number | null, most: number | null];

export const SWITCHES = ["links", "clean", "unique"] as const;
export type Switch = (typeof SWITCHES)[number];

export type Pad = (typeof PADS)[number];
/** What each launchpad is called on a button and in the address of the page. */
export const PAD_NAMES: Record<Pad, string> = { "pump.fun": "pump.fun", "Meteora DBC": "Meteora", "Raydium LaunchLab": "Raydium" };

/** `sort` is null as long as the tab's own order holds, `up` puts the smallest figure first. Without `pads` it is the coins of all. */
export type View = { tab: Tab; frame: Frame; sort: Sort | null; up: boolean; pads: readonly Pad[]; bounds: Partial<Record<Range, Bounds>> } & Record<Switch, boolean>;

/** The order a tab starts with. Trending and the watchlist keep the one they come in. */
export function orderOf({ tab, frame, sort, up }: View): { sort: Sort; up: boolean } | null {
  if (sort) return { sort, up };
  if (tab === "new") return { sort: "age", up: true };
  if (tab === "active") return { sort: "beats", up: false };
  if (tab === "gainers") return { sort: frame, up: false };
  if (tab === "volume") return { sort: "volume", up: false };
  return isOurs(tab) ? { sort: "curve", up: false } : null;
}

export const isFiltered = (view: View) => view.pads.length > 0 || Object.keys(view.bounds).length > 0 || SWITCHES.some((one) => view[one]);

const one = <T extends string>(all: readonly T[], text: string | null): T | null => all.find((entry) => entry === text) ?? null;
const number = (text: string | undefined) => (text && Number.isFinite(+text) && +text >= 0 ? +text : null);

function read(params: URLSearchParams): View {
  const bounds: View["bounds"] = {};
  for (const range of RANGES) {
    const [least, most] = params.get(range)?.split("..").map(number) ?? [];
    if (least != null || most != null) bounds[range] = [least ?? null, most ?? null];
  }
  return {
    tab: one(TABS.map(([id]) => id), params.get("tab")) ?? "new",
    frame: one(FRAMES, params.get("time")) ?? "1h",
    sort: one(SORTS, params.get("sort")),
    up: params.has("up"),
    pads: PADS.filter((pad) => params.get("from")?.split(",").includes(PAD_NAMES[pad].toLowerCase())),
    bounds,
    links: params.has("links"),
    clean: params.has("clean"),
    unique: params.has("unique"),
  };
}

function write({ tab, frame, sort, up, pads, bounds, ...switches }: View): string {
  const params = new URLSearchParams();
  if (tab !== "new") params.set("tab", tab);
  if (frame !== "1h") params.set("time", frame);
  if (sort) params.set("sort", sort);
  if (sort && up) params.set("up", "1");
  if (pads.length) params.set("from", pads.map((pad) => PAD_NAMES[pad].toLowerCase()).join(","));
  for (const range of RANGES) if (bounds[range]) params.set(range, bounds[range].map((n) => n ?? "").join(".."));
  for (const name of SWITCHES) if (switches[name]) params.set(name, "1");
  return params.toString();
}

export function useView(): [View, (patch: Partial<View>) => void] {
  const text = useSearchParams().toString();
  const view = useMemo(() => read(new URLSearchParams(text)), [text]);
  const change = useCallback((patch: Partial<View>) => {
    const query = write({ ...read(new URLSearchParams(location.search)), ...patch });
    history.replaceState(null, "", query ? `?${query}` : location.pathname);
  }, []);
  return [view, change];
}
