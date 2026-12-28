"use client";

import { useSyncExternalStore } from "react";

/** A small shared state container for client components. */
export function createStore<T extends object>(initial: T) {
  let state = initial;
  const listeners = new Set<() => void>();
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  const get = () => state;
  const set = (patch: Partial<T> | ((current: T) => Partial<T>)) => {
    const next = typeof patch === "function" ? patch(state) : patch;
    state = { ...state, ...next };
    for (const listener of listeners) listener();
  };
  const use = (): T => useSyncExternalStore(subscribe, get, () => initial);
  return { get, set, use, subscribe };
}
