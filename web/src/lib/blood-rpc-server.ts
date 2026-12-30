import "server-only";
import {
  type BatchDispatchOutcome,
  type BloodSource,
  createBloodRpcDispatcher,
  type FeesOracleResponse,
  HYBRID_CACHE_MAX,
  HYBRID_CACHE_TTL_MS,
  HybridStateCache,
  normalizeRpcPriorityFees,
  type ParsedRpcEnvelope,
  parseNodeLiveInfo,
  parseRpcEnvelope,
  parseSvmFees,
  toFeesOracleResponse,
} from "./blood-rpc";
import { giveToNode, seenByNode } from "./courier";
import {
  jitoGetBundleStatuses,
  jitoGetInflightBundleStatuses,
  jitoSendBundle,
  jitoSendTransaction,
} from "./jito";
import { postMarket, postState, readMarket, readNode, readState } from "./node";
import { rpc, RpcError } from "./rpc";

// Server-only Blood RPC runtime wiring Blood Node HTTP + QUIC courier, Blood SVM zero-RPC endpoints,
// bounded hybrid account-state LRU cache, and failover Solana RPC. Never exposes internal URLs or keys.

const NODE_URL = (process.env.NODE_URL ?? "http://127.0.0.1:4790").trim().replace(/\/+$/, "");
const SEND_KEY = (process.env.SEND_KEY ?? "").trim();
const JITO_UUID = (process.env.JITO_UUID ?? "").trim();
const JITO_RELAY_TIMEOUT_MS = 4_000;
const NODE_BLOCKHASH_TTL_MS = 400;
const NODE_TIMEOUT_MS = 1_500;
const NODE_CHECK_TIMEOUT_MS = 1_200;

const hybridAccountCache = new HybridStateCache(HYBRID_CACHE_MAX, HYBRID_CACHE_TTL_MS);

let cachedBlockhash: { until: number; promise: Promise<unknown> } | null = null;

function parseJsonSafe(raw: string | null | undefined): unknown {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/** Routes Jito JSON-RPC calls through Amsterdam Blood State first (x-send-key attached by postState). */
async function relayStateJito(
  path: string,
  body: string,
  timeoutMs = JITO_RELAY_TIMEOUT_MS,
): Promise<unknown> {
  return parseJsonSafe(await postState(path, body, timeoutMs));
}

const JITO_CALL_OPTS = {
  uuid: JITO_UUID || undefined,
  relay: relayStateJito,
  timeoutMs: JITO_RELAY_TIMEOUT_MS,
};

async function fetchNodeJson(path: string, timeoutMs: number): Promise<unknown> {
  try {
    const headers: Record<string, string> = SEND_KEY ? { "x-send-key": SEND_KEY } : {};
    const response = await fetch(NODE_URL + path, {
      headers,
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return null;
    return await response.json().catch(() => null);
  } catch {
    return null;
  }
}

function fetchNodeBlockhash(): Promise<unknown> {
  const now = Date.now();
  if (cachedBlockhash && cachedBlockhash.until > now) return cachedBlockhash.promise;
  const promise = fetchNodeJson("/blockhash", NODE_TIMEOUT_MS);
  cachedBlockhash = { until: now + NODE_BLOCKHASH_TTL_MS, promise };
  promise.then((value) => {
    if (value === null && cachedBlockhash?.promise === promise) cachedBlockhash = null;
  });
  return promise;
}

function fetchNodeBlockhashValid(hash: string): Promise<unknown> {
  return fetchNodeJson(`/blockhash/${hash}`, NODE_CHECK_TIMEOUT_MS);
}

const dispatcher = createBloodRpcDispatcher({
  async readNodeLive() {
    return parseJsonSafe(await readNode("/live", 1));
  },
  fetchNodeBlockhash,
  fetchNodeBlockhashValid,
  giveToNode,
  seenByNode,
  async readMarketJson(path: string, seconds: number) {
    return parseJsonSafe(await readMarket(path, seconds));
  },
  async postMarketJson(path: string, body: string | Uint8Array, timeoutMs?: number) {
    return parseJsonSafe(await postMarket(path, body, timeoutMs));
  },
  async readStateJson(path: string, seconds = 0, timeoutMs?: number) {
    return parseJsonSafe(await readState(path, seconds, timeoutMs));
  },
  async postStateJson(path: string, body: string | Uint8Array, timeoutMs?: number) {
    return parseJsonSafe(await postState(path, body, timeoutMs));
  },
  async readAbout(mint, opts) {
    const { aboutOf } = await import("./about-server");
    return aboutOf(mint, opts);
  },
  rpcCall: rpc,
  cache: hybridAccountCache,
  jitoSendBundle(encodedTxs, encoding) {
    return jitoSendBundle(encodedTxs, encoding, JITO_CALL_OPTS);
  },
  jitoSendTransaction(encodedTx, encoding, bundleOnly) {
    return jitoSendTransaction(encodedTx, encoding, {
      ...JITO_CALL_OPTS,
      ...(bundleOnly === true ? { bundleOnly: true } : {}),
    });
  },
  jitoGetBundleStatuses(bundleIds) {
    return jitoGetBundleStatuses(bundleIds, JITO_CALL_OPTS);
  },
  jitoGetInflightBundleStatuses(bundleIds) {
    return jitoGetInflightBundleStatuses(bundleIds, JITO_CALL_OPTS);
  },
});

/** Dispatches a validated single or batched Solana JSON-RPC 2.0 envelope through Blood RPC. */
export function dispatchBloodRpcEnvelope(
  envelope: ParsedRpcEnvelope,
): Promise<BatchDispatchOutcome> {
  return dispatcher.dispatchEnvelope(envelope);
}

/** Executes a single internal Solana JSON-RPC 2.0 call through Blood RPC's 3-tier dispatcher. */
export async function callBloodRpc<T>(
  method: string,
  params: unknown[] = [],
): Promise<{ value: T; source: BloodSource; rpcCalls: number }> {
  const envelope = parseRpcEnvelope({ jsonrpc: "2.0", id: 1, method, params });
  const outcome = await dispatcher.dispatchEnvelope(envelope);
  const res = Array.isArray(outcome.body) ? outcome.body[0] : outcome.body;
  if (!res) {
    throw new RpcError(`Empty Blood RPC response for ${method}`);
  }
  if ("error" in res) {
    throw new RpcError(res.error.message, res.error.data, res.error.code);
  }
  return {
    value: res.result as T,
    source: outcome.source,
    rpcCalls: outcome.rpcCalls,
  };
}

export type FeeOracleOutcome =
  | {
      ok: true;
      data: FeesOracleResponse;
      source: "blood-svm" | "rpc-fallback";
      rpcCalls: number;
    }
  | {
      ok: false;
      source: "rpc-fallback";
      rpcCalls: number;
    };

/** Resolves the live Priority Fee Oracle from Blood SVM (0 RPC), falling back to RPC only if Blood SVM is offline. */
export async function resolvePriorityFeeOracle(
  account: string | null,
): Promise<FeeOracleOutcome> {
  const path = account ? `/market/rpc/fees/${account}` : "/market/rpc/fees";
  const svmFees = parseSvmFees(parseJsonSafe(await readMarket(path, 1)));
  if (svmFees) {
    return {
      ok: true,
      data: toFeesOracleResponse(svmFees, "blood-svm"),
      source: "blood-svm",
      rpcCalls: 0,
    };
  }

  try {
    const [rpcRows, liveRaw] = await Promise.all([
      rpc<unknown>("getRecentPrioritizationFees", ...(account ? [[account]] : [])),
      readNode("/live", 1),
    ]);
    const liveSlot = parseNodeLiveInfo(parseJsonSafe(liveRaw))?.slot ?? 0;
    const normalized = normalizeRpcPriorityFees(rpcRows, liveSlot, account);
    return {
      ok: true,
      data: toFeesOracleResponse(normalized, "rpc-fallback"),
      source: "rpc-fallback",
      rpcCalls: 1,
    };
  } catch {
    return {
      ok: false,
      source: "rpc-fallback",
      rpcCalls: 1,
    };
  }
}
