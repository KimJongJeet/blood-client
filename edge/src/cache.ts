export interface CachedEdgeEntry {
  body: string;
  status: number;
  contentType: string;
  fetchedAt: number;
  freshUntil: number;
  staleUntil: number;
  originLatencyMs: string | null;
  originSource: string | null;
}

export interface EdgeWaitUntilCtx {
  waitUntil(promise: Promise<unknown>): void;
}

export interface EdgeCacheOptions {
  maxEntries?: number;
  maxBytes?: number;
  maxEntryBytes?: number;
}

interface L1Record {
  entry: CachedEdgeEntry;
  bytes: number;
}

interface CloudflareDefaultCache {
  match(request: string): Promise<Response | undefined>;
  put(request: string, response: Response): Promise<void>;
}

interface GlobalWithCaches {
  caches?: {
    default?: CloudflareDefaultCache;
  };
}

const DEFAULT_MAX_ENTRIES = 1024;
const DEFAULT_MAX_BYTES = 16 * 1024 * 1024;
const DEFAULT_MAX_ENTRY_BYTES = 1024 * 1024;
const EXPIRED_FAILOVER_GRACE_MS = 10_000;

const TEXT_ENCODER = new TextEncoder();

function getDefaultCache(): CloudflareDefaultCache | null {
  try {
    const scope = globalThis as unknown as GlobalWithCaches;
    const defaultCache = scope.caches?.default;
    if (!defaultCache) {
      return null;
    }
    return defaultCache;
  } catch {
    return null;
  }
}

export class EdgeCache {
  private readonly maxEntries: number;
  private readonly maxBytes: number;
  private readonly maxEntryBytes: number;
  private readonly l1: Map<string, L1Record>;
  private readonly inflight: Map<string, Promise<unknown>>;
  private totalBytes: number;

  constructor(options?: EdgeCacheOptions) {
    this.maxEntries = options?.maxEntries ?? DEFAULT_MAX_ENTRIES;
    this.maxBytes = options?.maxBytes ?? DEFAULT_MAX_BYTES;
    this.maxEntryBytes = options?.maxEntryBytes ?? DEFAULT_MAX_ENTRY_BYTES;
    this.l1 = new Map<string, L1Record>();
    this.inflight = new Map<string, Promise<unknown>>();
    this.totalBytes = 0;
  }

  getL1(
    key: string,
    now: number = Date.now(),
  ): { state: "HIT" | "STALE" | "EXPIRED" | "MISS"; entry?: CachedEdgeEntry } {
    const record = this.l1.get(key);
    if (!record) {
      return { state: "MISS" };
    }

    const { entry } = record;
    if (now <= entry.freshUntil) {
      // Touch LRU order by moving entry to the most-recently-used tail.
      this.l1.delete(key);
      this.l1.set(key, record);
      return { state: "HIT", entry };
    }

    if (now <= entry.staleUntil) {
      return { state: "STALE", entry };
    }

    if (now <= entry.staleUntil + EXPIRED_FAILOVER_GRACE_MS) {
      return { state: "EXPIRED", entry };
    }

    this.l1.delete(key);
    this.totalBytes = Math.max(0, this.totalBytes - record.bytes);
    return { state: "MISS" };
  }

  setL1(key: string, entry: CachedEdgeEntry): void {
    const existing = this.l1.get(key);
    if (existing) {
      this.l1.delete(key);
      this.totalBytes = Math.max(0, this.totalBytes - existing.bytes);
    }

    if (this.maxEntries <= 0 || this.maxBytes <= 0) {
      return;
    }

    const entryBytes = TEXT_ENCODER.encode(entry.body).byteLength;
    if (entryBytes > this.maxEntryBytes || entryBytes > this.maxBytes) {
      return;
    }

    this.l1.set(key, { entry, bytes: entryBytes });
    this.totalBytes += entryBytes;

    while (this.l1.size > this.maxEntries || this.totalBytes > this.maxBytes) {
      const oldestKey = this.l1.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      const oldest = this.l1.get(oldestKey);
      this.l1.delete(oldestKey);
      if (oldest) {
        this.totalBytes = Math.max(0, this.totalBytes - oldest.bytes);
      }
    }
  }

  singleflight<T>(key: string, fetcher: () => Promise<T>): Promise<T> {
    const existing = this.inflight.get(key);
    if (existing) {
      return existing as Promise<T>;
    }

    let rawPromise: Promise<T>;
    try {
      rawPromise = Promise.resolve(fetcher());
    } catch (err) {
      return Promise.reject(err);
    }

    const tracked = rawPromise.finally(() => {
      if (this.inflight.get(key) === tracked) {
        this.inflight.delete(key);
      }
    });

    this.inflight.set(key, tracked);
    return tracked;
  }

  async getL2(cacheUrl: string): Promise<Response | null> {
    const defaultCache = getDefaultCache();
    if (!defaultCache || typeof defaultCache.match !== "function") {
      return null;
    }

    try {
      const matched = await defaultCache.match(cacheUrl);
      return matched ?? null;
    } catch {
      return null;
    }
  }

  putL2(
    cacheUrl: string,
    response: Response,
    maxAgeSec: number,
    ctx?: EdgeWaitUntilCtx,
  ): void {
    if (!Number.isFinite(maxAgeSec) || maxAgeSec <= 0) {
      return;
    }

    const defaultCache = getDefaultCache();
    if (!defaultCache || typeof defaultCache.put !== "function") {
      return;
    }

    try {
      const cloned = response.clone();
      const headers = new Headers(cloned.headers);
      headers.set("cache-control", `public, max-age=${Math.floor(maxAgeSec)}`);
      headers.delete("set-cookie");

      const cacheableResponse = new Response(cloned.body, {
        status: cloned.status,
        statusText: cloned.statusText,
        headers,
      });

      const putPromise = Promise.resolve(
        defaultCache.put(cacheUrl, cacheableResponse),
      ).catch(() => {
        // L2 cache writes are best-effort and must not fail the response path.
      });

      if (ctx && typeof ctx.waitUntil === "function") {
        ctx.waitUntil(putPromise);
      }
    } catch {
      // Ignore clone or Cache API errors so response delivery is never blocked.
    }
  }

  stats(): { entries: number; bytes: number; inflight: number } {
    return {
      entries: this.l1.size,
      bytes: this.totalBytes,
      inflight: this.inflight.size,
    };
  }
}
