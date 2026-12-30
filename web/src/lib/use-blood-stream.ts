"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  bloodSocket,
  type BloodSocketTransport,
  subscribeBloodState,
} from "./blood-socket";
import { atNode } from "./door";
import {
  ALL_STREAM_CHANNELS,
  buildWsSubscribe,
  DEFAULT_WS_URL,
  extractStreamFees,
  LOCAL_WS_URL,
  parseWsNotification,
  type StreamChannel,
  type StreamEvent,
  type StreamFees,
  type WsSubscribeMethod,
} from "./stream-read";

export type { StreamChannel, StreamEvent, StreamFees };
export type StreamMode = "sse" | "ws";
export type StreamStatus = "connecting" | "live" | "paused" | "reconnecting" | "error";

export interface UseBloodStreamOptions {
  mode?: StreamMode;
  channels?: StreamChannel[];
  paused?: boolean;
  maxEvents?: number;
  wsUrl?: string;
  /** Optional callback triggered when native WS fails its initial connection so callers can switch to SSE cleanly. */
  onWsFallback?: () => void;
}

export interface UseBloodStreamResult {
  events: StreamEvent[];
  status: StreamStatus;
  mode: StreamMode;
  eventsPerSec: number;
  totalReceived: number;
  lastSlot: number;
  lastFees: StreamFees | null;
  clear: () => void;
  subscribeSignature: (sig: string) => void;
}

const DEFAULT_MAX_EVENTS = 80;
const MAX_SEEN_RING = 1_000;
const RATE_WINDOW_MS = 5_000;
const MAX_TRACKED_SIGS = 64;
const WS_CONNECT_FALLBACK_MS = 3_500;
const SSE_CHANNELS: readonly StreamChannel[] = ALL_STREAM_CHANNELS;

interface SendableSocket {
  readonly readyState: number;
  send: (data: string) => void;
  nextId?: () => number;
}

const UNSUBSCRIBE_METHOD: Record<WsSubscribeMethod, string> = {
  slotSubscribe: "slotUnsubscribe",
  blockSubscribe: "blockUnsubscribe",
  signatureSubscribe: "signatureUnsubscribe",
};

function extractStateStreamFees(rawFees: Record<string, unknown> | null): StreamFees | null {
  if (!rawFees) return null;
  const direct = extractStreamFees(rawFees);
  if (direct) return direct;
  const tiers =
    rawFees.tiers && typeof rawFees.tiers === "object" && !Array.isArray(rawFees.tiers)
      ? (rawFees.tiers as Record<string, unknown>)
      : null;
  if (!tiers) return null;
  const readTier = (val: unknown): number | undefined => {
    if (typeof val === "number" && Number.isFinite(val)) return val;
    if (val && typeof val === "object" && !Array.isArray(val)) {
      const n = (val as Record<string, unknown>).microLamportsPerCu;
      if (typeof n === "number" && Number.isFinite(n)) return n;
    }
    return undefined;
  };
  return extractStreamFees({
    economy: readTier(tiers.economy),
    standard: readTier(tiers.standard),
    fast: readTier(tiers.fast),
    turbo: readTier(tiers.turbo),
    ultra: readTier(tiers.ultra),
  });
}

function normalizeChannelKey(channels?: StreamChannel[]): string {
  if (!channels || channels.length === 0) return ALL_STREAM_CHANNELS.join(",");
  const allowed = new Set<string>(ALL_STREAM_CHANNELS);
  const picked = [...new Set(channels.filter((ch) => allowed.has(ch)))].sort();
  return picked.length > 0 ? picked.join(",") : ALL_STREAM_CHANNELS.join(",");
}

function resolveWsUrl(override?: string): string {
  if (typeof override === "string" && override.trim().length > 0) return override.trim();
  if (typeof window !== "undefined") {
    const host = window.location.hostname;
    if (host === "localhost" || host === "127.0.0.1") return LOCAL_WS_URL;
  }
  return DEFAULT_WS_URL;
}

function isStreamEvent(value: unknown): value is StreamEvent {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  return (
    typeof obj.id === "string" &&
    typeof obj.channel === "string" &&
    typeof obj.slot === "number" &&
    typeof obj.at === "number" &&
    typeof obj.summary === "string" &&
    typeof obj.payload === "object" &&
    obj.payload !== null
  );
}

/**
 * Live Blood Client push hook supporting both Server-Sent Events (`/api/stream`)
 * and direct native Blood Node WebSocket (`slotSubscribe` + `blockSubscribe` + `signatureSubscribe`).
 */
export function useBloodStream(options?: UseBloodStreamOptions): UseBloodStreamResult {
  const mode: StreamMode = options?.mode ?? "sse";
  const paused = options?.paused ?? false;
  const maxEvents = Math.max(1, Math.min(options?.maxEvents ?? DEFAULT_MAX_EVENTS, 500));
  const explicitWsUrl = options?.wsUrl;
  const channelKey = useMemo(() => normalizeChannelKey(options?.channels), [options?.channels]);

  const [events, setEvents] = useState<StreamEvent[]>([]);
  const [status, setStatus] = useState<StreamStatus>(paused ? "paused" : "connecting");
  const [eventsPerSec, setEventsPerSec] = useState<number>(0);
  const [totalReceived, setTotalReceived] = useState<number>(0);
  const [lastSlot, setLastSlot] = useState<number>(0);
  const [lastFees, setLastFees] = useState<StreamFees | null>(null);

  const seenIdsRef = useRef<Set<string>>(new Set());
  const rateTimestampsRef = useRef<number[]>([]);
  const lastSlotRef = useRef<number>(0);
  const maxEventsRef = useRef<number>(maxEvents);
  const wsRef = useRef<SendableSocket | null>(null);
  const onWsFallbackRef = useRef<(() => void) | undefined>(options?.onWsFallback);
  const nextRpcIdRef = useRef<number>(1);
  const pendingSigsRef = useRef<Set<string>>(new Set());
  const sigByRpcIdRef = useRef<Map<number, string>>(new Map());
  const sigBySubIdRef = useRef<Map<number, string>>(new Map());

  useEffect(() => {
    onWsFallbackRef.current = options?.onWsFallback;
  }, [options?.onWsFallback]);

  useEffect(() => {
    maxEventsRef.current = maxEvents;
    setEvents((prev) => (prev.length > maxEvents ? prev.slice(0, maxEvents) : prev));
  }, [maxEvents]);

  const computeRate = useCallback((now: number): number => {
    const cutoff = now - RATE_WINDOW_MS;
    const stamps = rateTimestampsRef.current;
    while (stamps.length > 0 && stamps[0] < cutoff) {
      stamps.shift();
    }
    return Math.round((stamps.length / (RATE_WINDOW_MS / 1000)) * 10) / 10;
  }, []);

  const ingestEvent = useCallback(
    (event: StreamEvent) => {
      const seen = seenIdsRef.current;
      if (seen.has(event.id)) return;
      seen.add(event.id);
      while (seen.size > MAX_SEEN_RING) {
        const oldest = seen.values().next().value;
        if (oldest === undefined) break;
        seen.delete(oldest);
      }

      const now = Date.now();
      rateTimestampsRef.current.push(now);
      setEventsPerSec(computeRate(now));
      setTotalReceived((prev) => prev + 1);

      if (event.slot > lastSlotRef.current) {
        lastSlotRef.current = event.slot;
        setLastSlot(event.slot);
      }

      if (event.channel === "fees") {
        const fees = extractStreamFees(event.payload);
        if (fees) setLastFees(fees);
      }

      setEvents((prev) => [event, ...prev].slice(0, maxEventsRef.current));
    },
    [computeRate],
  );

  // Decay eventsPerSec cleanly back to 0 when the feed is quiet or paused.
  useEffect(() => {
    const timer = setInterval(() => {
      setEventsPerSec(computeRate(Date.now()));
    }, 1_000);
    return () => clearInterval(timer);
  }, [computeRate]);

  // Main SSE / WebSocket lifecycle.
  useEffect(() => {
    if (paused) {
      setStatus("paused");
      return;
    }
    if (typeof window === "undefined") return;

    let cancelled = false;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let attempts = 0;

    const clearTimer = () => {
      if (reconnectTimer !== null) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
    };

    if (mode === "sse") {
      let source: EventSource | null = null;

      const connectSse = (isReconnect: boolean) => {
        if (cancelled) return;
        clearTimer();
        setStatus(isReconnect ? "reconnecting" : "connecting");

        const params = new URLSearchParams();
        params.set("channels", channelKey);
        if (lastSlotRef.current > 0) params.set("since", String(lastSlotRef.current));

        try {
          source = new EventSource(`/api/stream?${params.toString()}`);
        } catch {
          setStatus("error");
          return;
        }

        const handleEventFrame = (rawEvent: Event) => {
          if (cancelled) return;
          const data = (rawEvent as MessageEvent<string>).data;
          if (typeof data !== "string") return;
          try {
            const parsed: unknown = JSON.parse(data);
            if (isStreamEvent(parsed)) {
              attempts = 0;
              setStatus("live");
              ingestEvent(parsed);
            }
          } catch {
            // Ignore malformed SSE payload frames.
          }
        };

        source.addEventListener("hello", () => {
          if (cancelled) return;
          attempts = 0;
          setStatus("live");
        });

        for (const ch of SSE_CHANNELS) {
          source.addEventListener(ch, handleEventFrame);
        }

        source.addEventListener("reconnect", () => {
          if (cancelled) return;
          source?.close();
          source = null;
          attempts = 0;
          setStatus("reconnecting");
          reconnectTimer = setTimeout(() => connectSse(true), 400);
        });

        source.onerror = () => {
          if (cancelled) return;
          source?.close();
          source = null;
          attempts += 1;
          setStatus(attempts >= 4 ? "error" : "reconnecting");
          const delay = Math.min(1_000 * 2 ** (attempts - 1), 15_000);
          reconnectTimer = setTimeout(() => connectSse(true), delay);
        };
      };

      connectSse(false);

      return () => {
        cancelled = true;
        clearTimer();
        source?.close();
        source = null;
      };
    }

    // Native Blood Node WebSocket mode (`slotSubscribe` + `blockSubscribe` + `signatureSubscribe`).
    // Shares the singleton `BloodSocket` whenever the target URL matches so the browser keeps one socket open.
    const targetWsUrl = resolveWsUrl(explicitWsUrl);
    const ownedRpcIds = new Map<number, WsSubscribeMethod>();
    const ownedSubIds = new Map<number, WsSubscribeMethod>();
    let everOpened = false;
    let fallbackFired = false;
    let fallbackTimer: ReturnType<typeof setTimeout> | null = null;

    const clearFallbackTimer = () => {
      if (fallbackTimer !== null) {
        clearTimeout(fallbackTimer);
        fallbackTimer = null;
      }
    };

    const triggerWsFallback = () => {
      if (cancelled || everOpened || fallbackFired || !onWsFallbackRef.current) return;
      fallbackFired = true;
      clearFallbackTimer();
      onWsFallbackRef.current();
    };

    if (onWsFallbackRef.current) {
      fallbackTimer = setTimeout(triggerWsFallback, WS_CONNECT_FALLBACK_MS);
    }

    const sendSubscribe = (
      socket: SendableSocket,
      method: WsSubscribeMethod,
      params?: unknown[],
    ) => {
      const id = socket.nextId ? socket.nextId() : nextRpcIdRef.current++;
      ownedRpcIds.set(id, method);
      if (method === "signatureSubscribe" && typeof params?.[0] === "string") {
        sigByRpcIdRef.current.set(id, params[0]);
      }
      try {
        socket.send(buildWsSubscribe(id, method, params));
      } catch {
        ownedRpcIds.delete(id);
        // Socket closing; reconnect lifecycle will re-subscribe.
      }
    };

    const handleWsMessage = (rawData: string) => {
      if (cancelled) return;
      const parsed = parseWsNotification(rawData);
      if (!parsed) return;

      if ("ackId" in parsed) {
        const method = ownedRpcIds.get(parsed.ackId);
        if (method) {
          ownedRpcIds.delete(parsed.ackId);
          ownedSubIds.set(parsed.subscriptionId, method);
        }
        const trackedSig = sigByRpcIdRef.current.get(parsed.ackId);
        if (trackedSig) {
          sigByRpcIdRef.current.delete(parsed.ackId);
          sigBySubIdRef.current.set(parsed.subscriptionId, trackedSig);
        }
        return;
      }

      if ("error" in parsed) {
        return;
      }

      // Enrich signatureNotification with locally tracked signature if server omitted it.
      if (parsed.payload.kind === "signature" && !parsed.payload.signature) {
        const subId =
          typeof parsed.payload.subscription === "number" ? parsed.payload.subscription : null;
        const knownSig = subId !== null ? sigBySubIdRef.current.get(subId) : undefined;
        if (knownSig) {
          const enriched: StreamEvent = {
            ...parsed,
            id: `ws-sig-${knownSig}`,
            payload: { ...parsed.payload, signature: knownSig },
          };
          ingestEvent(enriched);
          return;
        }
      }

      ingestEvent(parsed);
    };

    const unsubscribeOwned = (socket: SendableSocket | null) => {
      if (!socket || socket.readyState !== WebSocket.OPEN || ownedSubIds.size === 0) {
        ownedSubIds.clear();
        return;
      }
      for (const [subId, method] of ownedSubIds) {
        const unsubMethod = UNSUBSCRIBE_METHOD[method];
        const id = socket.nextId ? socket.nextId() : nextRpcIdRef.current++;
        try {
          socket.send(
            JSON.stringify({
              jsonrpc: "2.0",
              id,
              method: unsubMethod,
              params: [subId],
            }),
          );
        } catch {
          // Ignore send errors while closing.
        }
      }
      ownedSubIds.clear();
    };

    // Multiplex onto the shared `BloodSocket` singleton when targeting the default WS endpoint.
    if (targetWsUrl === bloodSocket.wsUrl) {
      setStatus(bloodSocket.isOpen() ? "live" : "connecting");

      const unsubState = subscribeBloodState((snap) => {
        if (cancelled) return;
        if (snap.slot !== null && snap.slot > lastSlotRef.current) {
          lastSlotRef.current = snap.slot;
          setLastSlot(snap.slot);
        }
        const pushedFees = extractStateStreamFees(snap.fees);
        if (pushedFees) setLastFees(pushedFees);
      });

      const detachConsumer = bloodSocket.attachConsumer({
        onOpen: (socket: BloodSocketTransport) => {
          if (cancelled) return;
          everOpened = true;
          clearFallbackTimer();
          attempts = 0;
          wsRef.current = socket;
          ownedRpcIds.clear();
          ownedSubIds.clear();
          sigByRpcIdRef.current.clear();
          sigBySubIdRef.current.clear();
          setStatus("live");
          sendSubscribe(socket, "slotSubscribe");
          sendSubscribe(socket, "blockSubscribe", ["all"]);
          for (const sig of pendingSigsRef.current) {
            sendSubscribe(socket, "signatureSubscribe", [sig]);
          }
        },
        onMessage: (raw) => handleWsMessage(raw),
        onError: () => {
          if (cancelled) return;
          if (!everOpened) {
            triggerWsFallback();
            return;
          }
          setStatus(attempts >= 3 ? "error" : "reconnecting");
        },
        onClose: (hadOpened) => {
          wsRef.current = null;
          ownedRpcIds.clear();
          ownedSubIds.clear();
          if (cancelled) return;
          if (!everOpened && !hadOpened) {
            triggerWsFallback();
            return;
          }
          attempts += 1;
          setStatus(attempts >= 3 ? "error" : "reconnecting");
        },
      });

      return () => {
        cancelled = true;
        clearTimer();
        clearFallbackTimer();
        unsubscribeOwned(wsRef.current);
        wsRef.current = null;
        detachConsumer();
        unsubState();
      };
    }

    // Standalone WebSocket path when caller overrides `wsUrl` to a non-default endpoint.
    let socket: WebSocket | null = null;

    const connectWs = (isReconnect: boolean) => {
      if (cancelled) return;
      clearTimer();
      setStatus(isReconnect ? "reconnecting" : "connecting");

      try {
        socket = new WebSocket(atNode(targetWsUrl));
      } catch {
        if (!everOpened) {
          triggerWsFallback();
        } else {
          setStatus("error");
        }
        return;
      }
      wsRef.current = socket;

      socket.onopen = () => {
        if (cancelled || !socket) return;
        everOpened = true;
        clearFallbackTimer();
        attempts = 0;
        ownedRpcIds.clear();
        ownedSubIds.clear();
        sigByRpcIdRef.current.clear();
        sigBySubIdRef.current.clear();
        setStatus("live");
        sendSubscribe(socket, "slotSubscribe");
        sendSubscribe(socket, "blockSubscribe", ["all"]);
        for (const sig of pendingSigsRef.current) {
          sendSubscribe(socket, "signatureSubscribe", [sig]);
        }
      };

      socket.onmessage = (message) => {
        if (cancelled || typeof message.data !== "string") return;
        handleWsMessage(message.data);
      };

      socket.onerror = () => {
        if (cancelled) return;
        if (!everOpened) {
          triggerWsFallback();
          return;
        }
        setStatus(attempts >= 3 ? "error" : "reconnecting");
      };

      socket.onclose = () => {
        if (wsRef.current === socket) wsRef.current = null;
        socket = null;
        if (cancelled) return;
        if (!everOpened) {
          triggerWsFallback();
          return;
        }
        attempts += 1;
        setStatus(attempts >= 3 ? "error" : "reconnecting");
        const delay = Math.min(1_000 * 2 ** (attempts - 1), 15_000);
        reconnectTimer = setTimeout(() => connectWs(true), delay);
      };
    };

    connectWs(false);

    return () => {
      cancelled = true;
      clearTimer();
      clearFallbackTimer();
      if (socket) {
        socket.onopen = null;
        socket.onmessage = null;
        socket.onerror = null;
        socket.onclose = null;
        try {
          socket.close();
        } catch {
          // Ignore close errors on already-closed sockets.
        }
      }
      wsRef.current = null;
    };
  }, [mode, paused, channelKey, explicitWsUrl, ingestEvent]);

  const clear = useCallback(() => {
    seenIdsRef.current.clear();
    rateTimestampsRef.current = [];
    setEvents([]);
    setTotalReceived(0);
    setEventsPerSec(0);
  }, []);

  const subscribeSignature = useCallback((sig: string) => {
    const trimmed = sig.trim();
    if (!trimmed) return;
    const tracked = pendingSigsRef.current;
    tracked.add(trimmed);
    while (tracked.size > MAX_TRACKED_SIGS) {
      const oldest = tracked.values().next().value;
      if (oldest === undefined) break;
      tracked.delete(oldest);
    }

    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      const rpcId = ws.nextId ? ws.nextId() : nextRpcIdRef.current++;
      sigByRpcIdRef.current.set(rpcId, trimmed);
      try {
        ws.send(buildWsSubscribe(rpcId, "signatureSubscribe", [trimmed]));
      } catch {
        // Reconnect handler will re-send pending signatures on open.
      }
    }
  }, []);

  return {
    events,
    status,
    mode,
    eventsPerSec,
    totalReceived,
    lastSlot,
    lastFees,
    clear,
    subscribeSignature,
  };
}
