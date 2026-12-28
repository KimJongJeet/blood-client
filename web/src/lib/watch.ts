"use client";

import { useSyncExternalStore } from "react";
import { isAddress } from "./market-read";

// The coins somebody has marked with a star. They stay in this browser, and nobody else gets to know them.

const KEY = "blood-client:watchlist";
const MOST = 200;
const NONE: readonly string[] = [];

let known: readonly string[] | null = null;
const watchers = new Set<() => void>();

function load(): readonly string[] {
  try {
    const list: unknown = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    return Array.isArray(list) ? list.filter(isAddress).slice(0, MOST) : NONE;
  } catch {
    return NONE;
  }
}

const get = () => (known ??= load());
const tell = () => { for (const watcher of watchers) watcher(); };
/** Another tab of this browser has changed the list. */
const heard = ({ key }: StorageEvent) => {
  if (key !== KEY && key !== null) return;
  known = null;
  tell();
};

function watch(watcher: () => void) {
  if (!watchers.size) addEventListener("storage", heard);
  watchers.add(watcher);
  return () => {
    watchers.delete(watcher);
    if (!watchers.size) removeEventListener("storage", heard);
  };
}

/** The newest star first. */
export const useWatched = (): readonly string[] => useSyncExternalStore(watch, get, () => NONE);

export function star(mint: string) {
  const had = get();
  known = had.includes(mint) ? had.filter((one) => one !== mint) : [mint, ...had].slice(0, MOST);
  try {
    localStorage.setItem(KEY, JSON.stringify(known));
  } catch {
    // A browser that keeps nothing still shows it until the page is closed.
  }
  tell();
}
