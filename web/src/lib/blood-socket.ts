// SSR-safe singleton multiplexed WebSocket client for Blood RPC (`wss://rpc.bloodclient.app/ws`).
// Automatically subscribes to `bloodStateSubscribe` (gracefully ignoring `-32601` on older peers),
// caches the latest pushed chain state in RAM for 0.00 ms reads, multiplexes unary JSON-RPC calls
// over the live socket with zero-preflight `text/plain` HTTP fallback, and reference-counts its
// connection lifecycle so it only opens in the browser while at least one consumer is attached.

export const BLOOD_SOCKET_WS_URL =
  (typeof process !== "undefined" && process.env.NEXT_PUBLIC_WS_URL?.trim()) ||
  "wss://rpc.bloodclient.app/ws";

export const BLOOD_DIRECT_RPC_URL =
  (typeof process !== "undefined" && process.env.NEXT_PUBLIC_RPC_URL?.trim()) ||
  "https://rpc.bloodclient.app";

export const BLOOD_FALLBACK_RPC_URL = "/api/rpc";

const WS_OPEN = 1;
const INITIAL_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 15_000;
const DEFAULT_RPC_TIMEOUT_MS = 4_000;
const SYSTEM_PROGRAM_ID = "11111111111111111111111111111111";
const BASE58_HASH_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

export interface BloodStateSnapshot {
  slot: number | null;
  parent: number | null;
  blockhash: string | null;
  lastValidBlockHeight: number | null;
  fees: Record<string, unknown> | null;
  live: Record<string, unknown> | null;
  schedule: Record<string, unknown> | null;
  updatedAt: number | null;
  blockhashUpdatedAt: number | null;
  feesUpdatedAt: number | null;
  liveUpdatedAt: number | null;
}

export interface BloodRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

export interface BloodRpcCallResult<T = unknown> {
  jsonrpc: "2.0";
  id: number;
  result?: T;
  error?: BloodRpcErrorObject;
  transport: "ws" | "http";
  latencyMs: number;
  status?: number;
  serverLatencyMs?: string | null;
  source?: string | null;
  rpcCalls?: string | null;
}

export interface BloodSocketTransport {
  readonly readyState: number;
  send: (data: string) => void;
  nextId: () => number;
}

export interface BloodRawConsumer {
  onOpen?: (socket: BloodSocketTransport) => void;
  onMessage?: (raw: string) => void;
  onClose?: (hadOpened: boolean) => void;
  onError?: () => void;
}

export type BloodStateListener = (snapshot: BloodStateSnapshot) => void;

export interface BloodSocketClientOptions {
  wsUrl?: string;
  rpcUrl?: string;
  fallbackRpcUrl?: string | null;
  initialBackoffMs?: number;
  maxBackoffMs?: number;
  now?: () => number;
  fetcher?: typeof fetch;
  webSocketFactory?: (url: string) => WebSocket;
}

interface PendingRpcCall {
  resolve: (value: BloodRpcCallResult<unknown>) => void;
  fallback: () => void;
  timer: ReturnType<typeof setTimeout>;
  startedAt: number;
}

interface ParsedStateDelta {
  slot: number | null;
  parent: number | null;
  blockhash: string | null;
  lastValidBlockHeight: number | null;
  fees: Record<string, unknown> | null;
  live: Record<string, unknown> | null;
  schedule: Record<string, unknown> | null;
}

const EMPTY_SNAPSHOT: Readonly<BloodStateSnapshot> = Object.freeze({
  slot: null,
  parent: null,
  blockhash: null,
  lastValidBlockHeight: null,
  fees: null,
  live: null,
  schedule: null,
  updatedAt: null,
  blockhashUpdatedAt: null,
  feesUpdatedAt: null,
  liveUpdatedAt: null,
});

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function posInt(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    const n = Math.floor(value);
    return Number.isSafeInteger(n) ? n : null;
  }
  if (typeof value === "string" && /^\d{1,16}$/.test(value.trim())) {
    const n = Number(value.trim());
    return Number.isSafeInteger(n) && n > 0 ? n : null;
  }
  return null;
}

function validBlockhash(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!BASE58_HASH_RE.test(trimmed) || trimmed === SYSTEM_PROGRAM_ID) return null;
  return trimmed;
}

function perfNowMs(): number {
  if (typeof performance !== "undefined" && typeof performance.now === "function") {
    return performance.now();
  }
  return Date.now();
}

function hasBrowserWebSocket(): boolean {
  return typeof window !== "undefined" && typeof WebSocket !== "undefined";
}

function extractStateObject(raw: unknown): Record<string, unknown> | null {
  const obj = asRecord(raw);
  if (!obj) return null;
  const valueObj = asRecord(obj.value);
  if (valueObj) {
    const contextObj = asRecord(obj.context);
    return {
      ...(contextObj?.slot !== undefined ? { slot: contextObj.slot } : {}),
      ...valueObj,
    };
  }
  const nestedState = asRecord(obj.state);
  if (nestedState) {
    return { ...obj, ...nestedState };
  }
  return obj;
}

/**
 * Parses a `bloodStateNotification` result object (or flattened state payload) into a typed delta.
 * Tolerates both camelCase and snake_case keys as well as Solana `{ context, value }` wrappers.
 */
export function parseBloodStatePayload(raw: unknown): ParsedStateDelta | null {
  const obj = extractStateObject(raw);
  if (!obj) return null;

  const blockhashObj = asRecord(obj.blockhash);
  const rawFees = asRecord(obj.fees);
  const rawLive = asRecord(obj.live);
  const rawSchedule = asRecord(obj.schedule);

  const slot =
    posInt(obj.slot) ??
    posInt(rawLive?.slot) ??
    posInt(rawFees?.slot) ??
    posInt(blockhashObj?.slot);

  const parent =
    posInt(obj.parent ?? obj.parentSlot ?? obj.parent_slot) ??
    posInt(rawLive?.parent ?? rawLive?.parentSlot);

  const blockhash =
    validBlockhash(obj.blockhash) ??
    validBlockhash(blockhashObj?.blockhash) ??
    validBlockhash(obj.hash);

  const leftSlots = posInt(obj.left ?? blockhashObj?.left);
  const lastValidBlockHeight =
    posInt(
      obj.lastValidBlockHeight ??
        obj.last_valid_block_height ??
        obj.validUntilSlot ??
        obj.valid_until_slot ??
        blockhashObj?.lastValidBlockHeight ??
        blockhashObj?.last_valid_block_height ??
        blockhashObj?.valid_until_slot,
    ) ?? (slot !== null && leftSlots !== null ? slot + leftSlots : null);

  let fees: Record<string, unknown> | null = null;
  if (rawFees && Object.keys(rawFees).length > 0) {
    fees =
      slot !== null && rawFees.slot === undefined
        ? { ...rawFees, slot }
        : { ...rawFees };
  }

  let live: Record<string, unknown> | null = null;
  if (rawLive && Object.keys(rawLive).length > 0) {
    live =
      slot !== null && rawLive.slot === undefined
        ? { ...rawLive, slot }
        : { ...rawLive };
  } else if (
    obj.nodes !== undefined ||
    obj.courier !== undefined ||
    obj.prophet !== undefined ||
    obj.passed !== undefined
  ) {
    live = {
      ...(slot !== null ? { slot } : {}),
      ...(obj.nodes !== undefined ? { nodes: obj.nodes } : {}),
      ...(obj.passed !== undefined ? { passed: obj.passed } : {}),
      ...(obj.missed !== undefined ? { missed: obj.missed } : {}),
      ...(obj.rtt !== undefined ? { rtt: obj.rtt } : {}),
      ...(obj.courier !== undefined ? { courier: obj.courier } : {}),
      ...(obj.prophet !== undefined ? { prophet: obj.prophet } : {}),
    };
  }

  const schedule =
    rawSchedule && Object.keys(rawSchedule).length > 0 ? { ...rawSchedule } : null;

  if (
    slot === null &&
    parent === null &&
    blockhash === null &&
    lastValidBlockHeight === null &&
    fees === null &&
    live === null &&
    schedule === null
  ) {
    return null;
  }

  return {
    slot,
    parent,
    blockhash,
    lastValidBlockHeight,
    fees,
    live,
    schedule,
  };
}

/** Extracts an optional state delta from a standard `blockNotification` frame. */
function parseBlockNotificationDelta(paramsObj: Record<string, unknown>): ParsedStateDelta | null {
  const result = asRecord(paramsObj.result);
  if (!result) return null;
  const context = asRecord(result.context);
  const value = asRecord(result.value);
  const block = asRecord(value?.block);

  const slot = posInt(context?.slot ?? value?.slot ?? result.slot);
  const parent = posInt(
    result.parent ?? result.parentSlot ?? block?.parentSlot ?? block?.parent,
  );
  const blockhash = validBlockhash(
    result.blockhash ?? result.hash ?? block?.blockhash ?? block?.hash,
  );
  if (slot === null && blockhash === null) return null;
  return {
    slot,
    parent,
    blockhash,
    lastValidBlockHeight:
      posInt(block?.blockHeight) !== null
        ? posInt(block?.blockHeight)! + 150
        : slot !== null && blockhash !== null
          ? slot + 150
          : null,
    fees: null,
    live: null,
    schedule: null,
  };
}

/**
 * Reference-counted multiplexed WebSocket client for Blood RPC.
 * Keeps one persistent socket alive while subscribers are active, automatically pushes
 * `bloodStateSubscribe` snapshots into RAM, and supports multiplexed unary JSON-RPC calls.
 */
export class BloodSocketClient {
  readonly wsUrl: string;
  readonly rpcUrl: string;
  readonly fallbackRpcUrl: string | null;

  private readonly initialBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly nowFn: () => number;
  private readonly customFetcher?: typeof fetch;
  private readonly wsFactory?: (url: string) => WebSocket;

  private socket: WebSocket | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private attempts = 0;
  private refCount = 0;
  private nextRpcId = 1;
  private hasOpenedCurrent = false;

  private bloodStateReqId: number | null = null;
  private bloodStateSubId: number | null = null;
  private bloodStateUnsupported = false;

  private snapshot: BloodStateSnapshot = { ...EMPTY_SNAPSHOT };
  private readonly stateListeners = new Set<BloodStateListener>();
  private readonly rawConsumers = new Set<BloodRawConsumer>();
  private readonly pendingCalls = new Map<number, PendingRpcCall>();

  constructor(options?: BloodSocketClientOptions) {
    this.wsUrl = options?.wsUrl?.trim() || BLOOD_SOCKET_WS_URL;
    this.rpcUrl = options?.rpcUrl?.trim() || BLOOD_DIRECT_RPC_URL;
    this.fallbackRpcUrl =
      options?.fallbackRpcUrl === undefined
        ? BLOOD_FALLBACK_RPC_URL
        : options.fallbackRpcUrl;
    this.initialBackoffMs = Math.max(10, options?.initialBackoffMs ?? INITIAL_BACKOFF_MS);
    this.maxBackoffMs = Math.max(
      this.initialBackoffMs,
      options?.maxBackoffMs ?? MAX_BACKOFF_MS,
    );
    this.nowFn = options?.now ?? (() => Date.now());
    this.customFetcher = options?.fetcher;
    this.wsFactory = options?.webSocketFactory;
  }

  /** Returns the latest in-RAM Blood state snapshot synchronously (0.00 ms). */
  getSnapshot(): BloodStateSnapshot {
    return this.snapshot;
  }

  /** True while the underlying WebSocket is currently in the OPEN state. */
  isOpen(): boolean {
    return this.socket !== null && this.socket.readyState === WS_OPEN;
  }

  /** True if the peer explicitly replied `-32601` to `bloodStateSubscribe` on the active connection. */
  isBloodStateUnsupported(): boolean {
    return this.bloodStateUnsupported;
  }

  /** Current active subscriber reference count. */
  getRefCount(): number {
    return this.refCount;
  }

  /** Allocates a monotonically increasing numeric JSON-RPC id shared across all multiplexed callers. */
  allocateId(): number {
    return this.nextRpcId++;
  }

  /** Subscribes to pushed `BloodStateSnapshot` updates. Opens the socket when refCount transitions 0 -> 1. */
  subscribeState(listener: BloodStateListener): () => void {
    let active = true;
    this.stateListeners.add(listener);
    this.refCount += 1;
    this.ensureConnected();

    return () => {
      if (!active) return;
      active = false;
      this.stateListeners.delete(listener);
      this.releaseRef();
    };
  }

  /** Attaches a raw multiplexed stream consumer (e.g. `useBloodStream`) sharing this singleton socket. */
  attachConsumer(consumer: BloodRawConsumer): () => void {
    let active = true;
    this.rawConsumers.add(consumer);
    this.refCount += 1;

    if (this.isOpen()) {
      const transport = this.buildTransport();
      if (transport) {
        try {
          consumer.onOpen?.(transport);
        } catch {
          // Never let a single consumer break shared dispatch.
        }
      }
    } else {
      this.ensureConnected();
    }

    return () => {
      if (!active) return;
      active = false;
      this.rawConsumers.delete(consumer);
      this.releaseRef();
    };
  }

  /**
   * Executes a unary JSON-RPC 2.0 call over the already-open WebSocket (correlated by numeric `id`),
   * automatically falling back to zero-preflight `POST text/plain` HTTP when the socket is closed,
   * times out, disconnects mid-call, or returns `-32601` (peer does not yet support WS unary RPC).
   */
  async callRpc<T = unknown>(
    method: string,
    params?: unknown,
    timeoutMs = DEFAULT_RPC_TIMEOUT_MS,
  ): Promise<BloodRpcCallResult<T>> {
    const safeTimeout = Math.max(50, Math.floor(timeoutMs));
    const startedAt = perfNowMs();
    const ws = this.socket;

    if (ws && ws.readyState === WS_OPEN) {
      const id = this.allocateId();
      const payload = JSON.stringify({
        jsonrpc: "2.0",
        id,
        method,
        ...(params !== undefined ? { params } : {}),
      });

      const wsOutcome = await new Promise<BloodRpcCallResult<T> | null>((resolve) => {
        const timer = setTimeout(() => {
          this.pendingCalls.delete(id);
          this.maybeCloseIdle();
          resolve(null);
        }, safeTimeout);

        const entry: PendingRpcCall = {
          resolve: (res) => {
            clearTimeout(timer);
            this.pendingCalls.delete(id);
            this.maybeCloseIdle();
            resolve(res as BloodRpcCallResult<T>);
          },
          fallback: () => {
            clearTimeout(timer);
            this.pendingCalls.delete(id);
            this.maybeCloseIdle();
            resolve(null);
          },
          timer,
          startedAt,
        };

        this.pendingCalls.set(id, entry);

        try {
          ws.send(payload);
        } catch {
          clearTimeout(timer);
          this.pendingCalls.delete(id);
          this.maybeCloseIdle();
          resolve(null);
        }
      });

      if (wsOutcome !== null) {
        return wsOutcome;
      }
    }

    return this.postRpcTextPlain<T>(method, params, safeTimeout);
  }

  /** Closes the socket, cancels reconnect timers, and clears cached state (primarily for tests). */
  reset(): void {
    this.clearReconnectTimer();
    this.teardownSocket(true);
    this.refCount = 0;
    this.attempts = 0;
    this.nextRpcId = 1;
    this.bloodStateReqId = null;
    this.bloodStateSubId = null;
    this.bloodStateUnsupported = false;
    this.snapshot = { ...EMPTY_SNAPSHOT };
    this.stateListeners.clear();
    this.rawConsumers.clear();
  }

  /** Injects a parsed state delta directly into RAM (useful for deterministic tests or SSR hydration). */
  applyStateDelta(raw: unknown): boolean {
    const delta = parseBloodStatePayload(raw);
    if (!delta) return false;
    return this.mergeDelta(delta);
  }

  private buildTransport(): BloodSocketTransport | null {
    const ws = this.socket;
    if (!ws) return null;
    return {
      get readyState() {
        return ws.readyState;
      },
      send: (data: string) => {
        ws.send(data);
      },
      nextId: () => this.allocateId(),
    };
  }

  private releaseRef(): void {
    this.refCount = Math.max(0, this.refCount - 1);
    this.maybeCloseIdle();
  }

  private maybeCloseIdle(): void {
    if (this.refCount === 0 && this.pendingCalls.size === 0) {
      this.clearReconnectTimer();
      this.teardownSocket(false);
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private ensureConnected(): void {
    if (this.refCount <= 0) return;
    if (this.socket !== null) return;
    if (!this.wsFactory && !hasBrowserWebSocket()) return;

    this.clearReconnectTimer();

    let ws: WebSocket;
    try {
      ws = this.wsFactory ? this.wsFactory(this.wsUrl) : new WebSocket(this.wsUrl);
    } catch {
      this.scheduleReconnect();
      return;
    }

    this.socket = ws;
    this.hasOpenedCurrent = false;
    this.bloodStateReqId = null;
    this.bloodStateSubId = null;
    this.bloodStateUnsupported = false;

    ws.onopen = () => {
      if (this.socket !== ws) return;
      this.attempts = 0;
      this.hasOpenedCurrent = true;

      // Subscribe automatically to Blood's unified state stream (0.00 ms RAM push).
      const reqId = this.allocateId();
      this.bloodStateReqId = reqId;
      try {
        ws.send(
          JSON.stringify({
            jsonrpc: "2.0",
            id: reqId,
            method: "bloodStateSubscribe",
          }),
        );
      } catch {
        this.bloodStateReqId = null;
      }

      const transport = this.buildTransport();
      if (transport) {
        for (const consumer of this.rawConsumers) {
          try {
            consumer.onOpen?.(transport);
          } catch {
            // Isolate consumer errors.
          }
        }
      }
    };

    ws.onmessage = (event) => {
      if (this.socket !== ws) return;
      const raw = typeof event.data === "string" ? event.data : "";
      if (!raw) return;
      this.handleMessage(raw);
    };

    ws.onerror = () => {
      if (this.socket !== ws) return;
      for (const consumer of this.rawConsumers) {
        try {
          consumer.onError?.();
        } catch {
          // Isolate consumer errors.
        }
      }
    };

    ws.onclose = () => {
      if (this.socket !== ws) return;
      const hadOpened = this.hasOpenedCurrent;
      this.socket = null;
      this.bloodStateReqId = null;
      this.bloodStateSubId = null;
      this.failPendingCalls();

      for (const consumer of this.rawConsumers) {
        try {
          consumer.onClose?.(hadOpened);
        } catch {
          // Isolate consumer errors.
        }
      }

      if (this.refCount > 0) {
        this.scheduleReconnect();
      }
    };
  }

  private scheduleReconnect(): void {
    if (this.refCount <= 0 || this.reconnectTimer !== null) return;
    this.attempts += 1;
    const delay = Math.min(
      this.initialBackoffMs * 2 ** (this.attempts - 1),
      this.maxBackoffMs,
    );
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.ensureConnected();
    }, delay);
  }

  private teardownSocket(failCalls: boolean): void {
    const ws = this.socket;
    this.socket = null;
    this.bloodStateReqId = null;
    this.bloodStateSubId = null;
    if (ws) {
      ws.onopen = null;
      ws.onmessage = null;
      ws.onerror = null;
      ws.onclose = null;
      try {
        ws.close();
      } catch {
        // Ignore close errors on already-closed sockets.
      }
    }
    if (failCalls) {
      this.failPendingCalls();
    }
  }

  private failPendingCalls(): void {
    if (this.pendingCalls.size === 0) return;
    const entries = [...this.pendingCalls.values()];
    this.pendingCalls.clear();
    for (const entry of entries) {
      entry.fallback();
    }
  }

  private handleMessage(raw: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }

    const msg = asRecord(parsed);
    if (!msg) return;

    // 1. Check correlated responses by numeric JSON-RPC `id`.
    if (typeof msg.id === "number" && Number.isFinite(msg.id)) {
      const id = Math.floor(msg.id);

      // 1a. Response to our automatic `bloodStateSubscribe` handshake.
      if (this.bloodStateReqId !== null && id === this.bloodStateReqId) {
        this.bloodStateReqId = null;
        const errObj = asRecord(msg.error);
        if (errObj) {
          if (errObj.code === -32601) {
            // Peer does not support `bloodStateSubscribe` yet — degrade silently and keep WS open.
            this.bloodStateUnsupported = true;
          }
          return;
        }
        if (typeof msg.result === "number" && Number.isFinite(msg.result)) {
          this.bloodStateSubId = Math.floor(msg.result);
        } else {
          const resultObj = asRecord(msg.result);
          if (resultObj) {
            const subId = posInt(resultObj.subscription ?? resultObj.id);
            if (subId !== null) this.bloodStateSubId = subId;
            this.applyStateDelta(resultObj);
          }
        }
        return;
      }

      // 1b. Response to a multiplexed unary `callRpcOverWs` request.
      const pending = this.pendingCalls.get(id);
      if (pending) {
        const errObj = asRecord(msg.error);
        if (errObj && errObj.code === -32601) {
          // Server has not enabled unary WS RPC yet -> fall back transparently to HTTP text/plain.
          pending.fallback();
          return;
        }

        const latencyMs = Math.max(0, Math.round((perfNowMs() - pending.startedAt) * 100) / 100);
        if (errObj) {
          pending.resolve({
            jsonrpc: "2.0",
            id,
            error: {
              code: typeof errObj.code === "number" ? errObj.code : -32000,
              message:
                typeof errObj.message === "string" ? errObj.message : "WebSocket RPC error",
              ...(errObj.data !== undefined ? { data: errObj.data } : {}),
            },
            transport: "ws",
            latencyMs,
          });
        } else {
          pending.resolve({
            jsonrpc: "2.0",
            id,
            result: msg.result,
            transport: "ws",
            latencyMs,
          });
        }
        return;
      }
    }

    // 2. Push notifications (`bloodStateNotification` or `blockNotification` bonus blockhash capture).
    if (typeof msg.method === "string") {
      const params = asRecord(msg.params);
      if (msg.method === "bloodStateNotification" && params) {
        const subId = posInt(params.subscription);
        if (this.bloodStateSubId === null || subId === null || subId === this.bloodStateSubId) {
          const delta = parseBloodStatePayload(params.result ?? params);
          if (delta) this.mergeDelta(delta);
        }
      } else if (msg.method === "blockNotification" && params) {
        const delta = parseBlockNotificationDelta(params);
        if (delta) this.mergeDelta(delta);
      }
    }

    // 3. Forward raw frame to multiplexed stream consumers (e.g. `useBloodStream`).
    for (const consumer of this.rawConsumers) {
      try {
        consumer.onMessage?.(raw);
      } catch {
        // Isolate consumer errors.
      }
    }
  }

  private mergeDelta(delta: ParsedStateDelta): boolean {
    const prev = this.snapshot;
    const now = this.nowFn();

    // Prevent older out-of-order frames from regressing the chain head slot or blockhash.
    const slotRegressed =
      delta.slot !== null && prev.slot !== null && delta.slot < prev.slot;

    const nextSlot = slotRegressed ? prev.slot : (delta.slot ?? prev.slot);
    const nextParent = slotRegressed ? prev.parent : (delta.parent ?? prev.parent);
    const acceptBlockhash = !slotRegressed && delta.blockhash !== null;
    const nextBlockhash = acceptBlockhash ? delta.blockhash : prev.blockhash;
    const nextValidHeight = slotRegressed
      ? prev.lastValidBlockHeight
      : (delta.lastValidBlockHeight ?? prev.lastValidBlockHeight);

    const nextFees = delta.fees ?? prev.fees;
    const nextLive = delta.live ?? prev.live;
    const nextSchedule = delta.schedule ?? prev.schedule;

    const next: BloodStateSnapshot = {
      slot: nextSlot,
      parent: nextParent,
      blockhash: nextBlockhash,
      lastValidBlockHeight: nextValidHeight,
      fees: nextFees,
      live: nextLive,
      schedule: nextSchedule,
      updatedAt: now,
      blockhashUpdatedAt: acceptBlockhash ? now : prev.blockhashUpdatedAt,
      feesUpdatedAt: delta.fees !== null ? now : prev.feesUpdatedAt,
      liveUpdatedAt: delta.live !== null ? now : prev.liveUpdatedAt,
    };

    this.snapshot = next;
    for (const listener of this.stateListeners) {
      try {
        listener(next);
      } catch {
        // Isolate listener errors.
      }
    }
    return true;
  }

  private async postRpcTextPlain<T>(
    method: string,
    params: unknown,
    timeoutMs: number,
  ): Promise<BloodRpcCallResult<T>> {
    const fetchFn = this.customFetcher ?? globalThis.fetch;
    if (typeof fetchFn !== "function") {
      throw new Error("Fetch API is unavailable for Blood RPC fallback.");
    }

    const id = this.allocateId();
    const body = JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    });

    const postOnce = async (url: string): Promise<BloodRpcCallResult<T>> => {
      const startedAt = perfNowMs();
      const res = await fetchFn(url, {
        method: "POST",
        headers: { "content-type": "text/plain" },
        body,
        cache: "no-store",
        signal: AbortSignal.timeout(timeoutMs),
      });
      const latencyMs = Math.max(0, Math.round((perfNowMs() - startedAt) * 100) / 100);
      const rawText = await res.text();
      let parsed: unknown = null;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        parsed = null;
      }
      const obj = asRecord(parsed);
      const errObj = asRecord(obj?.error);
      const serverLatencyMs = res.headers.get("x-blood-latency-ms");
      const source = res.headers.get("x-blood-source");
      const rpcCalls = res.headers.get("x-blood-rpc-calls");

      if (errObj) {
        return {
          jsonrpc: "2.0",
          id,
          error: {
            code: typeof errObj.code === "number" ? errObj.code : -32000,
            message: typeof errObj.message === "string" ? errObj.message : "RPC error",
            ...(errObj.data !== undefined ? { data: errObj.data } : {}),
          },
          transport: "http",
          latencyMs,
          status: res.status,
          serverLatencyMs,
          source,
          rpcCalls,
        };
      }

      if (!res.ok) {
        return {
          jsonrpc: "2.0",
          id,
          error: {
            code: -32000,
            message: `HTTP ${res.status} ${res.statusText || "Error"}`.trim(),
          },
          transport: "http",
          latencyMs,
          status: res.status,
          serverLatencyMs,
          source,
          rpcCalls,
        };
      }

      return {
        jsonrpc: "2.0",
        id,
        result: obj?.result as T,
        transport: "http",
        latencyMs,
        status: res.status,
        serverLatencyMs,
        source,
        rpcCalls,
      };
    };

    try {
      return await postOnce(this.rpcUrl);
    } catch (err) {
      const canFallback =
        this.fallbackRpcUrl !== null &&
        this.fallbackRpcUrl !== this.rpcUrl &&
        (this.fallbackRpcUrl.startsWith("http://") ||
          this.fallbackRpcUrl.startsWith("https://") ||
          typeof window !== "undefined");
      if (!canFallback || !this.fallbackRpcUrl) throw err;
      return postOnce(this.fallbackRpcUrl);
    }
  }
}

/** Process-wide browser singleton `BloodSocket` instance (lazy: opens only when subscribed in a browser). */
export const bloodSocket = new BloodSocketClient();

/** Returns the latest in-RAM Blood state snapshot synchronously (`0.00 ms`). */
export function getBloodStateSnapshot(): BloodStateSnapshot {
  return bloodSocket.getSnapshot();
}

/** Subscribes to live pushed `BloodStateSnapshot` updates on the shared singleton `BloodSocket`. */
export function subscribeBloodState(listener: BloodStateListener): () => void {
  return bloodSocket.subscribeState(listener);
}

/** Returns true while the shared singleton `BloodSocket` WebSocket is currently OPEN. */
export function isBloodSocketOpen(): boolean {
  return bloodSocket.isOpen();
}

/**
 * Sends a unary JSON-RPC 2.0 request over the shared persistent `BloodSocket` when open,
 * falling back seamlessly to zero-preflight `POST text/plain` HTTP otherwise.
 */
export function callRpcOverWs<T = unknown>(
  method: string,
  params?: unknown,
  timeoutMs = DEFAULT_RPC_TIMEOUT_MS,
): Promise<BloodRpcCallResult<T>> {
  return bloodSocket.callRpc<T>(method, params, timeoutMs);
}
