"use client";

import { useSyncExternalStore } from "react";
import type { Live, NodeRow, Past } from "./feed-types";

// One reader for the whole page. The live page is asked for every second, the node list every
// minute; round trips in between come from the live page's beats.

/** `past` are the blocks that passed while the page was open, oldest first. The live page holds only the last few. */
type Feed = { live: Live | null; nodes: NodeRow[]; past: Past[] };

/** Blocks the page remembers, about a minute of them. */
const KEPT = 280;

const EMPTY: Feed = { live: null, nodes: [], past: [] };
let feed: Feed = EMPTY;
const watchers = new Set<() => void>();
let timer: ReturnType<typeof setTimeout> | undefined;
/** Counts the readers started, so that one that was called off cannot go on beside a new one. */
let turn = 0;
let nodesAt = 0;

const tell = (next: Feed) => {
  feed = next;
  for (const watcher of watchers) watcher();
};

/** The blocks we had and those that came. If the two do not meet, the page or the node slept, and only the new ones count. */
function join(had: Past[], came: Past[]): Past[] {
  const from = came[0]?.[0] ?? Infinity;
  if (!had.some(([slot]) => slot >= from)) return came.length ? came : had;
  return [...had.filter(([slot]) => slot < from), ...came].slice(-KEPT);
}

async function read<T>(path: string): Promise<T | null> {
  try {
    const answer = await fetch(path);
    return answer.ok ? ((await answer.json()) as T) : null;
  } catch {
    return null;
  }
}

async function round(mine: number) {
  if (!document.hidden) {
    const due = Date.now() - nodesAt > (feed.nodes.length ? 60_000 : 2_000);
    if (due) nodesAt = Date.now();
    const [live, list] = await Promise.all([read<Live>("/api/live"), due ? read<{ nodes: NodeRow[] }>("/api/nodes") : null]);
    let nodes = list?.nodes ?? feed.nodes;
    if (live && live.at !== feed.live?.at) {
      if (live.beats.length) {
        const heard = new Map(live.beats);
        nodes = nodes.map((row) => {
          const rtt = heard.get(row[0]);
          return rtt === undefined ? row : ([row[0], row[1], row[2], row[3], rtt, row[5]] as NodeRow);
        });
      }
      tell({ live, nodes, past: join(feed.past, live.blocks) });
    } else if (nodes !== feed.nodes) {
      tell({ ...feed, nodes });
    }
  }
  if (mine === turn) timer = setTimeout(round, 1000, mine);
}

function watch(watcher: () => void) {
  watchers.add(watcher);
  if (watchers.size === 1) void round(++turn);
  return () => {
    watchers.delete(watcher);
    if (watchers.size > 0) return;
    turn++;
    clearTimeout(timer);
  };
}

export const useFeed = () => useSyncExternalStore(watch, () => feed, () => EMPTY);
