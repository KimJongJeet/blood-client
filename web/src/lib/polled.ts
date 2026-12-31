"use client";

import { useCallback, useSyncExternalStore } from "react";
import { wait } from "./market-plan";

// Something that is asked for again and again: once for everybody on the page who looks at it, and never while the page is
// hidden. After a failure it waits longer each time, and what was there stays.

/** Whoever watches may have a pace of its own. */
type Entry<T> = { state: T; watchers: Map<() => void, number | undefined>; timer?: ReturnType<typeof setTimeout>; ran: number; failed: number; flying: boolean };

/** What nobody looks at any more is remembered for a while: this many of each. */
const REMEMBERED = 12;

/** `ask` hands back what to do with the state, which may have changed while it was waiting. `every` may depend on what is there. After
 *  failures it is `longest` until the next question at most. */
export function polled<T>(every: number | ((state: T) => number), empty: T, ask: (key: string, had: T) => Promise<(had: T) => T>, longest?: number) {
  const entries = new Map<string, Entry<T>>();
  let listening = false;

  const get = (key: string): T => entries.get(key)?.state ?? empty;
  const set = (key: string, change: (had: T) => T) => {
    const entry = entries.get(key);
    if (!entry) return;
    const next = change(entry.state);
    if (next === entry.state) return;
    entry.state = next;
    for (const watcher of entry.watchers.keys()) watcher();
  };
  /** The one who is in the greatest hurry sets the pace. */
  const paceOf = ({ state, watchers }: Entry<T>) => Math.min(...[...watchers.values()].map((own) => own ?? (typeof every === "number" ? every : every(state))));

  async function run(key: string, entry: Entry<T>) {
    if (entry.flying || document.hidden || !entry.watchers.size) return;
    entry.flying = true;
    entry.ran = Date.now();
    try {
      const change = await ask(key, entry.state);
      entry.failed = 0;
      set(key, change);
    } catch {
      entry.failed++;
    }
    entry.flying = false;
    plan(key, entry);
  }

  function plan(key: string, entry: Entry<T>) {
    clearTimeout(entry.timer);
    if (entry.watchers.size && !document.hidden) entry.timer = setTimeout(run, Math.max(entry.ran + wait(entry.failed, paceOf(entry), longest) - Date.now(), 0), key, entry);
  }

  /** Asks for as long as somebody watches. With `own` that often on account of this one. */
  function watch(key: string, watcher: () => void, own?: number) {
    if (!listening) document.addEventListener("visibilitychange", () => entries.forEach((entry, one) => plan(one, entry)));
    listening = true;
    const entry: Entry<T> = entries.get(key) ?? { state: empty, watchers: new Map(), ran: 0, failed: 0, flying: false };
    // The one that was looked at last stands at the end.
    entries.delete(key);
    entries.set(key, entry);
    entry.watchers.set(watcher, own);
    plan(key, entry);
    return () => {
      entry.watchers.delete(watcher);
      if (entry.watchers.size) return;
      clearTimeout(entry.timer);
      const old = [...entries].filter(([, { watchers, flying }]) => !watchers.size && !flying);
      for (const [one] of old.slice(0, Math.max(old.length - REMEMBERED, 0))) entries.delete(one);
    };
  }

  /** Somebody cannot wait for the next time. */
  function hurry(key: string) {
    const entry = entries.get(key);
    if (!entry) return;
    entry.ran = 0;
    if (!entry.flying) plan(key, entry);
  }

  const use = (key: string, own?: number): T =>
    useSyncExternalStore(
      useCallback((watcher: () => void) => watch(key, watcher, own), [key, own]),
      () => get(key),
      () => empty,
    );
  return { get, set, watch, use, hurry };
}
