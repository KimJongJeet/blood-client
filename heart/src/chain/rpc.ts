/** Questions to the chain over HTTP. Nothing that comes out of here, no error either, carries the address or its key. */
import { PublicKey, type AccountInfo } from "@solana/web3.js";
import { readTx, type RawTx, type Tx } from "./tx.ts";

export class RpcError extends Error {
  readonly code: number | null;

  constructor(message: string, code: number | null) {
    super(message);
    this.name = "RpcError";
    this.code = code;
  }
}

export type Account = AccountInfo<Buffer> | null;

/** A transaction as the list of an address names it. */
export interface Listed {
  signature: string;
  slot: number;
  err: unknown;
  blockTime?: number | null;
}

/** HTTP status codes indicating a hard auth or quota block on an endpoint. */
const HARD_BLOCK_HTTP = new Set([401, 402, 403]);
const HARD_BLOCK_MS = 300_000;
const SOFT_BLOCK_MS = 15_000;
/** JSON-RPC error codes that warrant cooling down the endpoint and failing over immediately. */
const FAILOVER_RPC_CODES = new Set([-32401, -32403, -32429, -32005, -32004, -32007, -32014, -32016, -32601, -32603]);
/** Between two questions to the same endpoint, so a long history does not burst its rate limit. */
const GAP_MS = 25;
/** Maximum signatures sent in one JSON-RPC batch request. */
const BATCH_CHUNK = 5;

const isBloodRpcUrl = (url: string): boolean => /bloodclient\.app\/api\/rpc/i.test(url) || /\/api\/rpc(?:\?|$)/i.test(url);

function sanitizeUrl(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return "[rpc]";
  }
}

function extractSecrets(urls: readonly string[]): { urls: string[]; keys: string[] } {
  const uniqueUrls = [...new Set(urls)].sort((a, b) => b.length - a.length);
  const keySet = new Set<string>();
  for (const raw of uniqueUrls) {
    const rawApiKey = /api[-_]?key=([^&]+)/i.exec(raw)?.[1];
    if (rawApiKey) keySet.add(rawApiKey);
    try {
      const parsed = new URL(raw);
      if (parsed.password) keySet.add(parsed.password);
      for (const [name, value] of parsed.searchParams.entries()) {
        if (!value) continue;
        if (/(key|token|secret|auth|pass)/i.test(name) || value.length > 5) keySet.add(value);
      }
    } catch {
      // Ignore malformed URLs during secret extraction.
    }
  }
  return { urls: uniqueUrls, keys: [...keySet].sort((a, b) => b.length - a.length) };
}

type SingleOutcome<T> =
  | { kind: "ok"; value: T }
  | { kind: "failover"; cooldownMs: number; error: RpcError }
  | { kind: "fatal"; error: RpcError };

type BatchOutcome =
  | { kind: "ok"; value: (RawTx | null)[] }
  | { kind: "failover"; cooldownMs: number; error: RpcError }
  | { kind: "batch-rejected" };

interface JsonRpcBody<T = unknown> {
  id?: unknown;
  result?: T;
  error?: { code?: unknown; message?: unknown };
}

function asObject(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

export class Rpc {
  readonly #urls: string[];
  readonly #scrubUrls: string[];
  readonly #scrubKeys: string[];
  readonly #blockedUntil = new Map<string, number>();
  readonly #nextAt = new Map<string, number>();
  #id = 0;

  constructor(url: string | readonly string[]) {
    const entries = (typeof url === "string" ? [url] : url).map((one) => one.trim()).filter(Boolean);
    const unique = [...new Set(entries)];
    if (unique.length === 0) throw new Error("At least one RPC URL is required.");
    this.#urls = unique;
    const secrets = extractSecrets(unique);
    this.#scrubUrls = secrets.urls;
    this.#scrubKeys = secrets.keys;
  }

  /** Sanitized origin + pathname of the currently preferred healthy endpoint. */
  get activeUrl(): string {
    return sanitizeUrl(this.#ordered(Date.now())[0] as string);
  }

  async call<T>(method: string, params: unknown[], { retries = 4, timeoutMs = 10_000 } = {}): Promise<T> {
    return this.#execute<T>(method, () => params, { retries, timeoutMs });
  }

  async #execute<T>(method: string, paramsFor: (url: string) => unknown[], { retries = 4, timeoutMs = 10_000 } = {}): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      const candidates = this.#ordered(Date.now());
      let lastError: RpcError | null = null;

      for (const url of candidates) {
        const outcome = await this.#askOne<T>(url, method, paramsFor(url), timeoutMs);
        if (outcome.kind === "ok") {
          this.#blockedUntil.delete(url);
          return outcome.value;
        }
        if (outcome.kind === "fatal") throw outcome.error;
        this.#blockedUntil.set(url, Date.now() + outcome.cooldownMs);
        lastError = outcome.error;
      }

      const error = lastError ?? new RpcError(`${method}: no RPC endpoints available`, null);
      if (attempt >= retries) throw error;
      await new Promise((done) => setTimeout(done, 250 * 2 ** attempt * (0.7 + Math.random() * 0.6)));
    }
  }

  #ordered(now: number): string[] {
    const ready: string[] = [];
    const blocked: { url: string; until: number; index: number }[] = [];
    this.#urls.forEach((url, index) => {
      const until = this.#blockedUntil.get(url) ?? 0;
      if (until <= now) ready.push(url);
      else blocked.push({ url, until, index });
    });
    blocked.sort((a, b) => a.until - b.until || a.index - b.index);
    return [...ready, ...blocked.map((entry) => entry.url)];
  }

  async #pace(url: string): Promise<void> {
    const now = performance.now();
    const prev = this.#nextAt.get(url) ?? 0;
    const next = Math.max(now, prev + GAP_MS);
    this.#nextAt.set(url, next);
    if (next > now) await new Promise((done) => setTimeout(done, next - now));
  }

  async #askOne<T>(url: string, method: string, params: unknown[], timeoutMs: number): Promise<SingleOutcome<T>> {
    await this.#pace(url);

    let status: number;
    let text: string;
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++this.#id, method, params }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      status = response.status;
      text = await response.text();
    } catch (error) {
      // The error of fetch can name the address, and the key may be in it.
      const cause = (error as { cause?: { code?: string } }).cause?.code ?? (error as Error).name;
      return {
        kind: "failover",
        cooldownMs: SOFT_BLOCK_MS,
        error: new RpcError(`${method}: no answer (${this.#clean(String(cause))})`, null),
      };
    }

    let body: JsonRpcBody<T> | null = null;
    try {
      body = asObject(JSON.parse(text)) as JsonRpcBody<T> | null;
    } catch {
      body = null;
    }

    if (HARD_BLOCK_HTTP.has(status)) {
      return { kind: "failover", cooldownMs: HARD_BLOCK_MS, error: this.#httpError(method, status, body) };
    }
    if (status === 429 || status >= 500) {
      return { kind: "failover", cooldownMs: SOFT_BLOCK_MS, error: this.#httpError(method, status, body) };
    }
    if (!body) {
      return {
        kind: "failover",
        cooldownMs: SOFT_BLOCK_MS,
        error: new RpcError(`${method}: status ${status} and no JSON`, null),
      };
    }
    if (body.error) {
      const code = typeof body.error.code === "number" ? body.error.code : null;
      const message = typeof body.error.message === "string" ? body.error.message : "";
      const error = new RpcError(`${method}: ${this.#clean(message)} (${code})`, code);
      if (code === null || FAILOVER_RPC_CODES.has(code)) {
        return { kind: "failover", cooldownMs: SOFT_BLOCK_MS, error };
      }
      return { kind: "fatal", error };
    }
    if (body.result === undefined) {
      return {
        kind: "failover",
        cooldownMs: SOFT_BLOCK_MS,
        error: new RpcError(`${method}: status ${status} and no result`, null),
      };
    }
    return { kind: "ok", value: body.result };
  }

  async #askBatchOne(
    url: string,
    requests: { jsonrpc: "2.0"; id: number; method: string; params: unknown[] }[],
    timeoutMs: number,
  ): Promise<BatchOutcome> {
    await this.#pace(url);

    let status: number;
    let text: string;
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(requests),
        signal: AbortSignal.timeout(timeoutMs),
      });
      status = response.status;
      text = await response.text();
    } catch (error) {
      const cause = (error as { cause?: { code?: string } }).cause?.code ?? (error as Error).name;
      return {
        kind: "failover",
        cooldownMs: SOFT_BLOCK_MS,
        error: new RpcError(`getTransaction: no answer (${this.#clean(String(cause))})`, null),
      };
    }

    let parsed: unknown;
    let validJson = true;
    try {
      parsed = JSON.parse(text);
    } catch {
      validJson = false;
    }

    const obj = validJson ? (asObject(parsed) as JsonRpcBody | null) : null;
    if (HARD_BLOCK_HTTP.has(status)) {
      return { kind: "failover", cooldownMs: HARD_BLOCK_MS, error: this.#httpError("getTransaction", status, obj) };
    }
    if (status === 429 || status >= 500) {
      return { kind: "failover", cooldownMs: SOFT_BLOCK_MS, error: this.#httpError("getTransaction", status, obj) };
    }
    if (!validJson) {
      if (status === 400) return { kind: "batch-rejected" };
      return {
        kind: "failover",
        cooldownMs: SOFT_BLOCK_MS,
        error: new RpcError(`getTransaction: status ${status} and no JSON`, null),
      };
    }
    if (!Array.isArray(parsed)) {
      if (obj?.error) {
        const code = typeof obj.error.code === "number" ? obj.error.code : null;
        if (code !== null && FAILOVER_RPC_CODES.has(code)) {
          const message = typeof obj.error.message === "string" ? obj.error.message : "";
          return {
            kind: "failover",
            cooldownMs: SOFT_BLOCK_MS,
            error: new RpcError(`getTransaction: ${this.#clean(message)} (${code})`, code),
          };
        }
      }
      return { kind: "batch-rejected" };
    }

    const byId = new Map<number, JsonRpcBody<RawTx | null>>();
    for (const rawItem of parsed) {
      const item = asObject(rawItem) as JsonRpcBody<RawTx | null> | null;
      if (!item) return { kind: "batch-rejected" };
      if (item.error) {
        const code = typeof item.error.code === "number" ? item.error.code : null;
        if (code !== null && FAILOVER_RPC_CODES.has(code)) {
          const message = typeof item.error.message === "string" ? item.error.message : "";
          return {
            kind: "failover",
            cooldownMs: SOFT_BLOCK_MS,
            error: new RpcError(`getTransaction: ${this.#clean(message)} (${code})`, code),
          };
        }
      }
      if (typeof item.id === "number") byId.set(item.id, item);
    }

    const results: (RawTx | null)[] = [];
    for (const req of requests) {
      const item = byId.get(req.id);
      if (!item || item.error || item.result === undefined) return { kind: "batch-rejected" };
      results.push(item.result);
    }
    return { kind: "ok", value: results };
  }

  #httpError(method: string, status: number, body: JsonRpcBody | null): RpcError {
    if (body?.error) {
      const code = typeof body.error.code === "number" ? body.error.code : status;
      const message = typeof body.error.message === "string" ? body.error.message : "";
      return new RpcError(`${method}: ${this.#clean(message)} (${code})`, code);
    }
    const detail = body ? `status ${status} and no result` : `status ${status} and no JSON`;
    return new RpcError(`${method}: ${detail}`, status);
  }

  #clean(text: string): string {
    let clean = text;
    for (const url of this.#scrubUrls) clean = clean.replaceAll(url, "[rpc]");
    for (const key of this.#scrubKeys) clean = clean.replaceAll(key, "[key]");
    return clean.replace(/(api[-_]?key=)[^\s&"',)]+/gi, "$1[key]").slice(0, 300);
  }

  /** Accounts as they stood together in one slot. */
  async accounts(keys: PublicKey[], { fresh = false } = {}): Promise<{ slot: number; accounts: Account[] }> {
    const addresses = keys.map((key) => key.toBase58());
    const { context, value } = await this.#execute<{ context: { slot: number }; value: (RawAccount | null)[] }>(
      "getMultipleAccounts",
      (url) => [
        addresses,
        fresh && isBloodRpcUrl(url)
          ? { encoding: "base64", commitment: "confirmed", noCache: true }
          : { encoding: "base64", commitment: "confirmed" },
      ],
    );
    if (value.length !== keys.length) throw new RpcError("getMultipleAccounts: some accounts are missing", null);
    return { slot: context.slot, accounts: value.map((one) => (one ? toAccount(one) : null)) };
  }

  /** The accounts of an owner for one token, with what is in them. */
  async tokenAccounts(owner: PublicKey, mint: PublicKey): Promise<{ key: PublicKey; account: AccountInfo<Buffer> }[]> {
    const { value } = await this.call<{ value: { pubkey: string; account: RawAccount }[] }>("getTokenAccountsByOwner", [
      owner.toBase58(),
      { mint: mint.toBase58() },
      { encoding: "base64", commitment: "confirmed" },
    ]);
    return value.map(({ pubkey, account }) => ({ key: new PublicKey(pubkey), account: toAccount(account) }));
  }

  /** One page of what names an address, newest first. `before` and `until` are signatures and not in it. */
  signatures(address: string, page: { before?: string; until?: string; limit: number }): Promise<Listed[]> {
    return this.call<Listed[]>("getSignaturesForAddress", [address, { ...page, commitment: "confirmed" }], { timeoutMs: 30_000 });
  }

  /** Null when the node does not know it (yet). */
  async transaction(signature: string, commitment: "confirmed" | "finalized" = "confirmed"): Promise<Tx | null> {
    const raw = await this.call<RawTx | null>("getTransaction", [signature, { encoding: "jsonParsed", commitment, maxSupportedTransactionVersion: 1 }]);
    return raw ? readTx(raw) : null;
  }

  /** Reads transactions in JSON-RPC batches of up to 5, falling back to individual calls if batching is rejected. */
  async transactions(signatures: string[], commitment: "confirmed" | "finalized" = "confirmed"): Promise<(Tx | null)[]> {
    if (signatures.length === 0) return [];
    const results: (Tx | null)[] = [];
    let batchAllowed = true;

    for (let from = 0; from < signatures.length; from += BATCH_CHUNK) {
      const chunk = signatures.slice(from, from + BATCH_CHUNK);
      if (!batchAllowed) {
        results.push(...(await Promise.all(chunk.map((sig) => this.transaction(sig, commitment)))));
        continue;
      }

      const batchRaw = await this.#transactionsChunk(chunk, commitment);
      if (batchRaw === "batch-rejected") {
        batchAllowed = false;
        results.push(...(await Promise.all(chunk.map((sig) => this.transaction(sig, commitment)))));
      } else {
        results.push(...batchRaw.map((raw) => (raw ? readTx(raw) : null)));
      }
    }

    return results;
  }

  async #transactionsChunk(
    signatures: string[],
    commitment: "confirmed" | "finalized",
    { retries = 4, timeoutMs = 15_000 } = {},
  ): Promise<(RawTx | null)[] | "batch-rejected"> {
    const requests = signatures.map((signature) => ({
      jsonrpc: "2.0" as const,
      id: ++this.#id,
      method: "getTransaction",
      params: [signature, { encoding: "jsonParsed", commitment, maxSupportedTransactionVersion: 1 }],
    }));

    for (let attempt = 0; ; attempt++) {
      const candidates = this.#ordered(Date.now());
      let lastError: RpcError | null = null;
      let sawBatchRejected = false;

      for (const url of candidates) {
        const outcome = await this.#askBatchOne(url, requests, timeoutMs);
        if (outcome.kind === "ok") {
          this.#blockedUntil.delete(url);
          return outcome.value;
        }
        if (outcome.kind === "batch-rejected") {
          sawBatchRejected = true;
          continue;
        }
        this.#blockedUntil.set(url, Date.now() + outcome.cooldownMs);
        lastError = outcome.error;
      }

      if (sawBatchRejected) return "batch-rejected";
      const error = lastError ?? new RpcError("getTransaction: no RPC endpoints available", null);
      if (attempt >= retries) throw error;
      await new Promise((done) => setTimeout(done, 250 * 2 ** attempt * (0.7 + Math.random() * 0.6)));
    }
  }
}

interface RawAccount {
  data: [string, "base64"];
  executable: boolean;
  lamports: number;
  owner: string;
}

const toAccount = (raw: RawAccount): AccountInfo<Buffer> => ({
  data: Buffer.from(raw.data[0], "base64"),
  executable: raw.executable,
  lamports: raw.lamports,
  owner: new PublicKey(raw.owner),
});
