"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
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
const SSE_CHANNELS: readonly StreamChannel[] = ALL_STREAM_CHANNELS;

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
 * and direct native Blood Node WebSocket (`slotSubscribe` + `blocksSubscribe` + `signatureSubscribe`).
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
  const wsRef = useRef<WebSocket | null>(null);
  const nextRpcIdRef = useRef<number>(1);
  const pendingSigsRef = useRef<Set<string>>(new Set());
  const sigByRpcIdRef = useRef<Map<number, string>>(new Map());
  const sigBySubIdRef = useRef<Map<number, string>>(new Map());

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

    // Native Blood Node WebSocket mode (`slotSubscribe` + `blocksSubscribe` + `signatureSubscribe`).
    const targetWsUrl = resolveWsUrl(explicitWsUrl);
    let socket: WebSocket | null = null;

    const sendSubscribe = (ws: WebSocket, method: "slotSubscribe" | "blocksSubscribe" | "signatureSubscribe", params?: unknown[]) => {
      const id = nextRpcIdRef.current++;
      if (method === "signatureSubscribe" && typeof params?.[0] === "string") {
        sigByRpcIdRef.current.set(id, params[0]);
      }
      try {
        ws.send(buildWsSubscribe(id, method, params));
      } catch {
        // Socket closing; onclose will schedule reconnect.
      }
    };

    const connectWs = (isReconnect: boolean) => {
      if (cancelled) return;
      clearTimer();
      setStatus(isReconnect ? "reconnecting" : "connecting");

      try {
        socket = new WebSocket(targetWsUrl);
      } catch {
        setStatus("error");
        return;
      }
      wsRef.current = socket;

      socket.onopen = () => {
        if (cancelled || !socket) return;
        attempts = 0;
        sigByRpcIdRef.current.clear();
        sigBySubIdRef.current.clear();
        setStatus("live");
        sendSubscribe(socket, "slotSubscribe");
        sendSubscribe(socket, "blocksSubscribe");
        for (const sig of pendingSigsRef.current) {
          sendSubscribe(socket, "signatureSubscribe", [sig]);
        }
      };

      socket.onmessage = (message) => {
        if (cancelled || typeof message.data !== "string") return;
        const parsed = parseWsNotification(message.data);
        if (!parsed) return;

        if ("ackId" in parsed) {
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
          const subId = typeof parsed.payload.subscription === "number" ? parsed.payload.subscription : null;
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

      socket.onerror = () => {
        if (cancelled) return;
        setStatus(attempts >= 3 ? "error" : "reconnecting");
      };

      socket.onclose = () => {
        if (wsRef.current === socket) wsRef.current = null;
        socket = null;
        if (cancelled) return;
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
      const rpcId = nextRpcIdRef.current++;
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
