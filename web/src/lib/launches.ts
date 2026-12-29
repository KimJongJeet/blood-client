"use client";

import { useEffect, useState } from "react";
import { idle, type Launch, type LaunchPage } from "./launch";

// New coins on pump.fun, as our node read them out of the blocks (`node/coins.blood`). `/api/coins` thins its page out.

/** `coins` are all that the page has heard of, newest first, and `came` the ones that are here since it was opened. */
export type Launches = Pick<LaunchPage, "at" | "minute" | "late"> & {
  got: number;
  coins: Launch[];
  came: Set<string>;
  /** True while the `/api/stream` SSE push stream is connected and receiving events. */
  pushLive?: boolean;
  /** Latest live `standard` (p50) priority fee in micro-lamports/CU from SSE `fees` events. */
  liveFeeStd?: number | null;
  /** Latest live `fast` (p75) priority fee in micro-lamports/CU from SSE `fees` events. */
  liveFeeFast?: number | null;
};

const EVERY = 2_000;
const PUSH_COOLDOWN_MS = 700;
const PUSH_DEBOUNCE_MS = 60;
const SKIP_POLL_MS = 1_500;
const KEPT = 600;
const STREAM_URL = "/api/stream?channels=blocks,swaps,fees";

function finiteFee(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : null;
}

function positiveSlot(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

function parseSseJson(raw: Event): Record<string, unknown> | null {
  const data = (raw as MessageEvent<unknown>).data;
  if (typeof data !== "string" || data.length === 0) return null;
  try {
    const parsed: unknown = JSON.parse(data);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function payloadOf(event: Record<string, unknown>): Record<string, unknown> {
  const nested = event.payload;
  return nested && typeof nested === "object" && !Array.isArray(nested)
    ? (nested as Record<string, unknown>)
    : event;
}

function parseFeeTiers(payload: Record<string, unknown>): { standard: number | null; fast: number | null } | null {
  const nested =
    payload.fees && typeof payload.fees === "object" && !Array.isArray(payload.fees)
      ? (payload.fees as Record<string, unknown>)
      : null;
  const standard = finiteFee(payload.standard) ?? (nested ? finiteFee(nested.standard) : null);
  const fast = finiteFee(payload.fast) ?? (nested ? finiteFee(nested.fast) : null);
  if (standard === null && fast === null) return null;
  return { standard, fast };
}

function join(had: Launches | null, page: LaunchPage): Launches {
  // What is as new as the page's own list and not on it was in a block that the network went on without.
  const from = page.newest.at(-1)?.[0] ?? Infinity;
  const told = new Set([...page.newest, ...page.busiest].map(([, , , mint]) => mint));
  // What fell off the page is not among the busy ones any more.
  const quiet = had?.coins.filter(([slot, , , mint]) => slot < from && !told.has(mint)).map((coin) => idle(coin, had.at, page.at)) ?? [];
  const older = [...page.busiest, ...quiet].sort((a, b) => b[0] - a[0]);
  const known = new Set(had?.coins.map(([, , , mint]) => mint));
  const came = new Set(had ? [...had.came, ...page.newest.map(([, , , mint]) => mint).filter((mint) => !known.has(mint))] : []);
  return { at: page.at, minute: page.minute, late: page.late, got: performance.now(), coins: [...page.newest, ...older].slice(0, KEPT), came };
}

/** Asks for the coins as long as the page is looked at, accelerated by `/api/stream` SSE push events. */
export function useLaunches(): Launches | null {
  const [launches, setLaunches] = useState<Launches | null>(null);
  useEffect(() => {
    let pollTimer: ReturnType<typeof setTimeout> | undefined;
    let pushTimer: ReturnType<typeof setTimeout> | undefined;
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
    let source: EventSource | null = null;
    let gone = false;
    let inFlight = false;
    let pendingPush = false;
    let lastFetchStart = 0;
    let lastFetchDone = 0;
    let lastSlot = 0;
    let sseAttempts = 0;
    let pushLive = false;
    let liveFeeStd: number | null = null;
    let liveFeeFast: number | null = null;

    const syncMeta = () => {
      if (gone) return;
      setLaunches((had) => {
        if (!had) return had;
        if (had.pushLive === pushLive && had.liveFeeStd === liveFeeStd && had.liveFeeFast === liveFeeFast) {
          return had;
        }
        return { ...had, pushLive, liveFeeStd, liveFeeFast };
      });
    };

    const schedulePushRefresh = () => {
      if (gone || document.hidden) return;
      if (inFlight) {
        pendingPush = true;
        return;
      }
      if (pushTimer !== undefined) return;
      const sinceLast = lastFetchStart > 0 ? performance.now() - Math.max(lastFetchStart, lastFetchDone) : Infinity;
      const wait = Math.max(PUSH_DEBOUNCE_MS, PUSH_COOLDOWN_MS - sinceLast);
      pushTimer = setTimeout(() => {
        pushTimer = undefined;
        void fetchCoins();
      }, wait);
    };

    const fetchCoins = async () => {
      if (gone || document.hidden || inFlight) return;
      inFlight = true;
      lastFetchStart = performance.now();
      try {
        const answer = await fetch("/api/coins", { signal: AbortSignal.timeout(8_000) });
        const page = answer.ok ? ((await answer.json()) as LaunchPage) : null;
        lastFetchDone = performance.now();
        if (page && !gone) {
          setLaunches((had) => ({
            ...join(had, page),
            pushLive,
            liveFeeStd,
            liveFeeFast,
          }));
        }
      } catch {
        // The next round asks again.
      } finally {
        inFlight = false;
        if (pendingPush && !gone && !document.hidden) {
          pendingPush = false;
          schedulePushRefresh();
        }
      }
    };

    const closeStream = () => {
      if (reconnectTimer !== undefined) {
        clearTimeout(reconnectTimer);
        reconnectTimer = undefined;
      }
      if (source) {
        source.close();
        source = null;
      }
      if (pushLive) {
        pushLive = false;
        syncMeta();
      }
    };

    const openStream = (isReconnect: boolean) => {
      if (gone || document.hidden || source || typeof EventSource === "undefined") return;
      if (reconnectTimer !== undefined) {
        clearTimeout(reconnectTimer);
        reconnectTimer = undefined;
      }

      const url = isReconnect && lastSlot > 0 ? `${STREAM_URL}&since=${lastSlot}` : STREAM_URL;
      let es: EventSource;
      try {
        es = new EventSource(url);
      } catch {
        return;
      }
      source = es;

      es.addEventListener("hello", () => {
        if (gone || source !== es) return;
        sseAttempts = 0;
        if (!pushLive) {
          pushLive = true;
          syncMeta();
        }
      });

      es.addEventListener("fees", (raw) => {
        if (gone || source !== es) return;
        const parsed = parseSseJson(raw);
        if (!parsed) return;
        sseAttempts = 0;
        const slot = positiveSlot(parsed.slot);
        if (slot > lastSlot) lastSlot = slot;
        const fees = parseFeeTiers(payloadOf(parsed));
        let changed = !pushLive;
        pushLive = true;
        if (fees) {
          if (fees.standard !== null && fees.standard !== liveFeeStd) {
            liveFeeStd = fees.standard;
            changed = true;
          }
          if (fees.fast !== null && fees.fast !== liveFeeFast) {
            liveFeeFast = fees.fast;
            changed = true;
          }
        }
        if (changed) syncMeta();
      });

      es.addEventListener("blocks", (raw) => {
        if (gone || source !== es) return;
        const parsed = parseSseJson(raw);
        sseAttempts = 0;
        const slot = parsed ? positiveSlot(parsed.slot) : 0;
        if (slot > lastSlot) lastSlot = slot;
        if (!pushLive) {
          pushLive = true;
          syncMeta();
        }
        schedulePushRefresh();
      });

      es.addEventListener("swaps", (raw) => {
        if (gone || source !== es) return;
        const parsed = parseSseJson(raw);
        if (!parsed) return;
        sseAttempts = 0;
        const slot = positiveSlot(parsed.slot);
        if (slot > lastSlot) lastSlot = slot;
        if (!pushLive) {
          pushLive = true;
          syncMeta();
        }
        const payload = payloadOf(parsed);
        const kind = typeof payload.kind === "string" ? payload.kind.trim().toLowerCase() : "";
        if (kind === "create" || kind === "launch" || kind === "birth") {
          schedulePushRefresh();
        }
      });

      es.addEventListener("reconnect", (raw) => {
        if (gone || source !== es) return;
        const parsed = parseSseJson(raw);
        const slot = parsed ? positiveSlot(parsed.lastSlot) : 0;
        if (slot > lastSlot) lastSlot = slot;
        const retry =
          parsed && typeof parsed.retryMs === "number" && Number.isFinite(parsed.retryMs)
            ? Math.max(250, Math.min(Math.round(parsed.retryMs), 5_000))
            : 450;
        es.close();
        source = null;
        sseAttempts = 0;
        if (!document.hidden) {
          reconnectTimer = setTimeout(() => openStream(true), retry);
        }
      });

      es.onerror = () => {
        if (gone || source !== es) return;
        es.close();
        source = null;
        if (pushLive) {
          pushLive = false;
          syncMeta();
        }
        if (document.hidden) return;
        sseAttempts += 1;
        const delay = Math.min(1_500 * 2 ** (sseAttempts - 1), 20_000);
        reconnectTimer = setTimeout(() => openStream(true), delay);
      };
    };

    const round = async (initial = false) => {
      if (!gone && !document.hidden) {
        const sinceFetch = lastFetchStart > 0 ? performance.now() - Math.max(lastFetchStart, lastFetchDone) : Infinity;
        const skipDuplicate = !initial && pushLive && sinceFetch < SKIP_POLL_MS;
        if (!skipDuplicate) {
          await fetchCoins();
        }
      }
      if (!gone) pollTimer = setTimeout(() => void round(false), EVERY);
    };

    const onVisibilityChange = () => {
      if (gone) return;
      if (document.hidden) {
        if (pushTimer !== undefined) {
          clearTimeout(pushTimer);
          pushTimer = undefined;
        }
        pendingPush = false;
        closeStream();
      } else {
        openStream(lastSlot > 0);
        if (lastFetchStart === 0 || performance.now() - Math.max(lastFetchStart, lastFetchDone) >= EVERY) {
          void fetchCoins();
        }
      }
    };

    document.addEventListener("visibilitychange", onVisibilityChange);
    openStream(false);
    void round(true);

    return () => {
      gone = true;
      clearTimeout(pollTimer);
      clearTimeout(pushTimer);
      clearTimeout(reconnectTimer);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      if (source) {
        source.close();
        source = null;
      }
    };
  }, []);
  return launches;
}
