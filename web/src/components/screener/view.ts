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

/** What a coin can be filtered by in figures, and among them those of the chosen time. Ages are minutes, money is dollars, shares are percent. */
export const RANGES = ["age", "cap", "liquidity", "curve", "holders", "top", "snipers", "dev", "change", "volume", "txs", "buys", "sells", "traders", "coins", "bonds"] as const;
export type Range = (typeof RANGES)[number];
export const TIMED: readonly Range[] = ["change", "volume", "txs", "buys", "sells", "traders"];
export type Bounds = readonly [least: number | null, most: number | null];

/** Any link at all, each of the three, no copies, and none that pump.fun's own bot trades. */
export const SWITCHES = ["links", "site", "x", "telegram", "unique", "calm"] as const;
export type Switch = (typeof SWITCHES)[number];

/** What a coin trades against. */
export const PAIRS = ["SOL", "USDC", "Other"] as const;
export type Pair = (typeof PAIRS)[number];

export type Pad = (typeof PADS)[number];
/** What each launchpad is called on a button and in the address of the page. */
export const PAD_NAMES: Record<Pad, string> = { "pump.fun": "pump.fun", "Meteora DBC": "Meteora", "Raydium LaunchLab": "Raydium" };

/** `sort` is null as long as the tab's own order holds, `up` puts the smallest figure first. Without `pads` it is the coins of all, and so it is
 *  with `pairs`. `has` and `lacks` are words with commas between them: a name or a ticker has one of the first, and none of the others. */
export type View = { tab: Tab; frame: Frame; sort: Sort | null; up: boolean; pads: readonly Pad[]; pairs: readonly Pair[]; has: string; lacks: string; bounds: Partial<Record<Range, Bounds>> } & Record<Switch, boolean>;
/** Nothing is filtered. */
export const NONE = { pads: [], pairs: [], has: "", lacks: "", bounds: {}, links: false, site: false, x: false, telegram: false, unique: false, calm: false } satisfies Partial<View>;

/** The order a tab starts with. Trending and the watchlist keep the one they come in. */
export function orderOf({ tab, frame, sort, up }: View): { sort: Sort; up: boolean } | null {
  if (sort) return { sort, up };
  if (tab === "new") return { sort: "age", up: true };
  if (tab === "active") return { sort: "beats", up: false };
  if (tab === "gainers") return { sort: frame, up: false };
  if (tab === "volume") return { sort: "volume", up: false };
  return isOurs(tab) ? { sort: "curve", up: false } : null;
}

/** How many filters are set. */
export const howMany = ({ pads, pairs, has, lacks, bounds, ...view }: View) => [pads.length, pairs.length, has, lacks].filter(Boolean).length + Object.keys(bounds).length + SWITCHES.filter((one) => view[one]).length;
export const isFiltered = (view: View) => howMany(view) > 0;

const one = <T extends string>(all: readonly T[], text: string | null): T | null => all.find((entry) => entry === text) ?? null;
const some = <T extends string>(all: readonly T[], text: string | null, name: (one: T) => string) => all.filter((entry) => text?.split(",").includes(name(entry).toLowerCase()));

export function read(params: URLSearchParams): View {
  const bounds: View["bounds"] = {};
  for (const range of RANGES) {
    // Only a price goes below zero.
    const [least, most] = params.get(range)?.split("..").map((text) => (text && Number.isFinite(+text) && (+text >= 0 || range === "change") ? +text : null)) ?? [];
    if (least != null || most != null) bounds[range] = [least ?? null, most ?? null];
  }
  // It was a switch once.
  if (params.has("clean")) bounds.dev ??= [null, 5];
  return {
    tab: one(TABS.map(([id]) => id), params.get("tab")) ?? "new",
    frame: one(FRAMES, params.get("time")) ?? "1h",
    sort: one(SORTS, params.get("sort")),
    up: params.has("up"),
    pads: some(PADS, params.get("from"), (pad) => PAD_NAMES[pad]),
    pairs: some(PAIRS, params.get("pair"), (pair) => pair),
    has: params.get("with") ?? "",
    lacks: params.get("without") ?? "",
    bounds,
    ...(Object.fromEntries(SWITCHES.map((name) => [name, params.has(name)])) as Record<Switch, boolean>),
  };
}

export function write({ tab, frame, sort, up, pads, pairs, has, lacks, bounds, ...switches }: View): string {
  const params = new URLSearchParams();
  if (tab !== "new") params.set("tab", tab);
  if (frame !== "1h") params.set("time", frame);
  if (sort) params.set("sort", sort);
  if (sort && up) params.set("up", "1");
  if (pads.length) params.set("from", pads.map((pad) => PAD_NAMES[pad].toLowerCase()).join(","));
  if (pairs.length) params.set("pair", pairs.join(",").toLowerCase());
  if (has) params.set("with", has);
  if (lacks) params.set("without", lacks);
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
