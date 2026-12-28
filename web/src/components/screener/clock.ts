"use client";

import { useEffect, useState, useSyncExternalStore } from "react";
import type { Launches } from "@/lib/launches";
import { age } from "@/lib/money";

// The node's time. A browser's own clock may be wrong, and an answer is a little old when it gets here.

let ahead: number | null = null;
const watchers = new Set<() => void>();
let timer: ReturnType<typeof setInterval> | undefined;

export function setClock({ at, got }: Launches) {
  ahead = Math.max(ahead ?? -Infinity, at + performance.now() - got - Date.now());
}
export const now = () => Date.now() + (ahead ?? 0);

function watch(watcher: () => void) {
  watchers.add(watcher);
  timer ??= setInterval(() => { for (const one of watchers) one(); }, 1000);
  return () => {
    watchers.delete(watcher);
    if (watchers.size) return;
    clearInterval(timer);
    timer = undefined;
  };
}

/** How old something is, in its largest unit. Only what this text stands in is drawn again when it changes. */
export const useAge = (made: number | null) => useSyncExternalStore(watch, () => (made === null ? "-" : age((now() - made) / 1000)), () => "-");

/** Whether the window is as `query` says. True on the server. */
export function useMedia(query: string): boolean {
  const [fits, setFits] = useState(true);
  useEffect(() => {
    const list = matchMedia(query);
    const look = () => setFits(list.matches);
    look();
    list.addEventListener("change", look);
    return () => list.removeEventListener("change", look);
  }, [query]);
  return fits;
}
