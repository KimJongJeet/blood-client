"use client";

import { useSyncExternalStore } from "react";
import { OWN_LOGOS, pictureOf } from "./picture";
import { wire } from "./wire";

// The small pictures of long lists. All that are missing come in one question, together with whatever else the page asks for, and what has
// come once stays for as long as the page is open.

/** So many go into one question, and so many stay. */
const [MOST, KEPT] = [48, 2_000];
/** Seconds until a picture that was not there is asked for once more. That of a coin that was just made can take a moment. */
const AGAIN = [1, 1, 1, 1, 2, 3, 5, 10, 20, 40];
/** So long nobody asks for the picture of a coin that has just come, because the list brings it. */
const COMES_MS = 6_000;
/** Rows that appear together ask together. Later ones can wait so long for others to go along with. */
const [GATHERS_MS, PATIENCE_MS] = [20, 3_000];

const faces = new Map<string, string>();
const wanted = new Map<string, { watchers: Set<() => void>; tries: number; due: number }>();
const coming = new Map<string, number>();
let timer: ReturnType<typeof setTimeout> | undefined;
let flying = false;
let first = true;

function take(mint: string, face: string | 1) {
  faces.set(mint, face === 1 ? pictureOf(mint) : face);
  for (const watcher of wanted.get(mint)?.watchers ?? []) watcher();
}

/** Pictures that came with something else, and coins whose pictures will. */
export function bringFaces(here: Record<string, string | 1>, later: string[]) {
  const now = Date.now();
  for (const [mint, until] of coming) if (until < now) coming.delete(mint);
  for (const mint of later) coming.set(mint, now + COMES_MS);
  for (const [mint, face] of Object.entries(here)) take(mint, face);
}

function plan() {
  clearTimeout(timer);
  const due = Math.min(...[...wanted].flatMap(([mint, one]) => (faces.has(mint) ? [] : [one.due])));
  if (!flying && !document.hidden && Number.isFinite(due)) timer = setTimeout(ask, Math.max(due - Date.now(), GATHERS_MS));
}

async function ask() {
  const now = Date.now();
  const mints = [...wanted].filter(([mint, one]) => !faces.has(mint) && one.due <= now).map(([mint]) => mint).slice(0, MOST).sort();
  if (!mints.length) return plan();
  flying = true;
  const answer = await wire(`/api/faces/${mints.join(",")}`, first ? undefined : PATIENCE_MS).then((said) => (said.ok ? (said.json() as Promise<(string | 1 | null)[]>) : []), () => []);
  first = flying = false;
  mints.forEach((mint, i) => {
    const one = wanted.get(mint);
    if (answer[i]) take(mint, answer[i]);
    else if (one) one.due = Date.now() + (AGAIN[one.tries++] ?? Infinity) * 1_000;
  });
  for (const mint of faces.keys()) {
    if (faces.size <= KEPT) break;
    if (!wanted.has(mint)) faces.delete(mint);
  }
  plan();
}

function watch(mint: string, watcher: () => void) {
  if (!wanted.size) document.addEventListener("visibilitychange", plan);
  const one = wanted.get(mint) ?? { watchers: new Set(), tries: 0, due: coming.get(mint) ?? 0 };
  wanted.set(mint, one);
  one.watchers.add(watcher);
  if (!faces.has(mint)) plan();
  return () => {
    one.watchers.delete(watcher);
    if (!one.watchers.size) wanted.delete(mint);
    if (!wanted.size) document.removeEventListener("visibilitychange", plan);
  };
}

/** Where the small picture of a coin is, or null as long as there is none. */
export const useFace = (mint: string): string | null =>
  useSyncExternalStore((watcher) => (OWN_LOGOS.has(mint) ? () => undefined : watch(mint, watcher)), () => OWN_LOGOS.get(mint) ?? faces.get(mint) ?? null, () => OWN_LOGOS.get(mint) ?? null);
