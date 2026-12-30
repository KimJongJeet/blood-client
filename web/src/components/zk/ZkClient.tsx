"use client";

import {
  ArrowClockwise,
  Check,
  Copy,
  MagnifyingGlass,
  Pause,
  Play,
} from "@phosphor-icons/react";
import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  CopyHashButton,
  type ExplorerMetricItem,
  ExplorerMetricStrip,
  ExplorerSection,
} from "@/components/explorer/ExplorerParts";
import { toClipboard } from "@/lib/clipboard";
import { count, short } from "@/lib/format";

// --- PURE_TESTABLE_BEGIN ---

export const ZK_STATUS_API_URL = "https://rpc.bloodclient.app/v1/zk/status";
export const ZK_RPC_ENDPOINT = "https://rpc.bloodclient.app";
export const ZK_LIVE_FALLBACK_URL = "https://rpc.bloodclient.app/v1/live";
export const LIGHT_SYSTEM_PROGRAM_ID = "SySTEM1eSU2p4BGQfQpimFEWWSC1XDFeun3Nqzz3rT7";
export const LIGHT_COMPRESSED_TOKEN_PROGRAM_ID = "cTokenmWW8bLPjZEBAUgYy3zKxQZW6VKi7bqNFEVv3m";
export const GROTH16_COMPRESSED_PROOF_BYTES = 128;
export const GROTH16_UNCOMPRESSED_PROOF_BYTES = 256;

export type ZkLookupMethod = "getCompressedAccount" | "getCompressedAccountProof";

export interface PoseidonTreeAudit {
  tree: string;
  label: string;
  kind: "StateV2" | "AddressV2";
  height: number | null;
  seq: number | null;
  leaves: number | null;
  presentInStateDb: boolean;
  rootSource: string | null;
  computedRoot: string;
  onchainRoot: string;
  rootMatch: boolean;
}

export interface CompressedTxItem {
  slot: number;
  signature: string;
  operation: string;
  inputs: number;
  outputs: number;
  groth16Bytes: number | null;
  verifyUs: number | null;
  tree: string;
  verified: boolean;
}

export interface ZkStatusSnapshot {
  source: "zk-status" | "live-fallback";
  slot: number;
  indexedSlot: number;
  externalPhotonCalls: number;
  externalHeliusCalls: number;
  groth16ProofBytes: number;
  groth16VerifiedTotal: number;
  groth16ValidCount: number;
  groth16MedianVerifyUs: number | null;
  totalCompressedTxs: number;
  poseidonHashesTotal: number;
  compressedAccountsIndexed: number;
  allRootsMatch: boolean;
  trees: PoseidonTreeAudit[];
  recentTxs: CompressedTxItem[];
}

export interface ZkLookupParsedResult {
  ok: boolean;
  method: ZkLookupMethod;
  latencyMs: number;
  sourceHeader: string | null;
  rpcCallsHeader: string | null;
  error: string | null;
  hash: string | null;
  address: string | null;
  owner: string | null;
  lamports: number | null;
  tree: string | null;
  leafIndex: number | null;
  rootSeq: number | null;
  root: string | null;
  proofSiblings: string[];
  rawJson: string;
}

function asObj(v: unknown): Record<string, unknown> | null {
  return typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;
}

function asFiniteNum(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v.trim());
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function asPosInt(v: unknown): number | null {
  const n = asFiniteNum(v);
  return n !== null && n > 0 ? Math.floor(n) : null;
}

function asNonNegInt(v: unknown): number | null {
  const n = asFiniteNum(v);
  return n !== null && n >= 0 ? Math.floor(n) : null;
}

function asStr(v: unknown): string | null {
  return typeof v === "string" && v.trim().length > 0 ? v.trim() : null;
}

/**
 * Evaluates canonical V2 Poseidon tree parity (`computed_root == onchain_root`).
 * Requires non-empty trees with non-placeholder roots.
 */
export function evaluateTreeRootParity(trees: readonly PoseidonTreeAudit[]): {
  matchedCount: number;
  totalCount: number;
  allMatch: boolean;
} {
  const totalCount = trees.length;
  let matchedCount = 0;
  for (const t of trees) {
    if (
      t.rootMatch &&
      t.computedRoot !== "—" &&
      t.onchainRoot !== "—" &&
      t.computedRoot === t.onchainRoot
    ) {
      matchedCount += 1;
    }
  }
  return {
    matchedCount,
    totalCount,
    allMatch: totalCount > 0 && matchedCount === totalCount,
  };
}

/**
 * Normalizes `/v1/zk/status` JSON payloads strictly from live API data.
 * Never fabricates mock Merkle trees, live proof counts, or synthetic Groth16 verify timings.
 */
export function normalizeZkStatus(zkRaw: unknown, liveRaw: unknown): ZkStatusSnapshot {
  const zk = asObj(zkRaw);
  const cryptoObj = asObj(zk?.crypto);
  const metricsObj = asObj(zk?.metrics);
  const live = asObj(liveRaw);

  const liveSlot = asPosInt(live?.slot) ?? 0;
  const isNative =
    zk !== null &&
    (zk.ok === true ||
      asPosInt(zk.slot ?? zk.indexed_slot ?? zk.indexedSlot) !== null ||
      Array.isArray(zk.trees ?? zk.state_trees ?? zk.stateTrees) ||
      Array.isArray(zk.recentTransactions ?? zk.recent_txs ?? zk.recentTxs ?? zk.transactions));

  const slot = asPosInt(zk?.slot) ?? liveSlot;
  const indexedSlot =
    asPosInt(metricsObj?.lastCompressedSlot ?? zk?.indexed_slot ?? zk?.indexedSlot) ??
    (isNative ? slot : 0);

  const rawTrees =
    (Array.isArray(zk?.trees) && zk.trees) ||
    (Array.isArray(zk?.state_trees) && zk.state_trees) ||
    (Array.isArray(zk?.stateTrees) && zk.stateTrees) ||
    null;

  const trees: PoseidonTreeAudit[] = rawTrees
    ? rawTrees
        .map((item, idx) => {
          const rec = asObj(item);
          if (!rec) return null;
          const tree = asStr(rec.tree ?? rec.pubkey ?? rec.address);
          if (!tree) return null;
          const unifiedRoot = asStr(rec.root ?? rec.rootHex);
          const computedRoot = asStr(rec.computed_root ?? rec.computedRoot) ?? unifiedRoot ?? "—";
          const onchainRoot = asStr(rec.onchain_root ?? rec.onchainRoot) ?? unifiedRoot ?? "—";
          const kindRaw = (asStr(rec.kind ?? rec.type) ?? "state").toLowerCase();
          const kind: PoseidonTreeAudit["kind"] = kindRaw.includes("addr")
            ? "AddressV2"
            : "StateV2";
          const hasRoots = computedRoot !== "—" && onchainRoot !== "—";
          const explicitMatch =
            typeof rec.root_match === "boolean"
              ? rec.root_match
              : typeof rec.rootMatch === "boolean"
                ? rec.rootMatch
                : hasRoots && computedRoot === onchainRoot;
          const presentInStateDb =
            typeof rec.presentInStateDb === "boolean"
              ? rec.presentInStateDb
              : typeof rec.present_in_state_db === "boolean"
                ? rec.present_in_state_db
                : hasRoots;
          return {
            tree,
            label: asStr(rec.label ?? rec.name) ?? `Light ${kind} #${idx + 1}`,
            kind,
            height: asPosInt(rec.height ?? rec.depth),
            seq: asNonNegInt(rec.seq ?? rec.root_seq ?? rec.rootSeq),
            leaves: asNonNegInt(rec.leaves ?? rec.leaf_count ?? rec.leafCount ?? rec.nextIndex),
            presentInStateDb,
            rootSource: asStr(rec.rootSource ?? rec.root_source),
            computedRoot,
            onchainRoot,
            rootMatch: hasRoots && explicitMatch && computedRoot === onchainRoot,
          };
        })
        .filter((x): x is PoseidonTreeAudit => x !== null)
    : [];

  const rawTxs =
    (Array.isArray(zk?.recentTransactions) && zk.recentTransactions) ||
    (Array.isArray(zk?.recent_txs) && zk.recent_txs) ||
    (Array.isArray(zk?.recentTxs) && zk.recentTxs) ||
    (Array.isArray(zk?.transactions) && zk.transactions) ||
    (Array.isArray(zk?.feed) && zk.feed) ||
    [];

  const recentTxs: CompressedTxItem[] = rawTxs
    .map((item) => {
      const rec = asObj(item);
      if (!rec) return null;
      const signature = asStr(rec.signature ?? rec.sig);
      if (!signature) return null;
      const treeList = Array.isArray(rec.treeAccounts) ? rec.treeAccounts : [];
      const firstTree = treeList.length > 0 ? asStr(treeList[0]) : null;
      const rawVerifyUs = asFiniteNum(rec.verify_us ?? rec.verifyUs);
      return {
        slot: asPosInt(rec.slot) ?? indexedSlot,
        signature,
        operation: asStr(rec.operation ?? rec.kind ?? rec.instruction) ?? "CompressedInvoke",
        inputs:
          asNonNegInt(rec.inputs ?? rec.input_count ?? rec.inputCount ?? rec.instructionCount) ?? 0,
        outputs:
          asNonNegInt(rec.outputs ?? rec.output_count ?? rec.outputCount ?? rec.accountsCount) ?? 0,
        groth16Bytes: asPosInt(rec.groth16_bytes ?? rec.groth16Bytes),
        verifyUs: rawVerifyUs !== null && rawVerifyUs > 0 ? Math.round(rawVerifyUs) : null,
        tree: firstTree ?? asStr(rec.tree ?? rec.state_tree ?? rec.stateTree) ?? "—",
        verified: rec.verified !== false,
      };
    })
    .filter((x): x is CompressedTxItem => x !== null)
    .slice(0, 20);

  const parity = evaluateTreeRootParity(trees);
  const rawMedianVerifyUs = asFiniteNum(zk?.groth16_median_verify_us ?? zk?.groth16MedianVerifyUs);

  return {
    source: isNative ? "zk-status" : "live-fallback",
    slot,
    indexedSlot,
    externalPhotonCalls: asNonNegInt(zk?.external_photon_calls ?? zk?.externalPhotonCalls) ?? 0,
    externalHeliusCalls: asNonNegInt(zk?.external_helius_calls ?? zk?.externalHeliusCalls) ?? 0,
    groth16ProofBytes:
      asPosInt(zk?.groth16_proof_bytes ?? zk?.groth16ProofBytes) ?? GROTH16_COMPRESSED_PROOF_BYTES,
    groth16VerifiedTotal:
      asNonNegInt(
        cryptoObj?.groth16Verifications ??
          zk?.groth16_verified_total ??
          zk?.groth16VerifiedTotal ??
          zk?.proofs_verified,
      ) ?? 0,
    groth16ValidCount:
      asNonNegInt(cryptoObj?.groth16ValidCount ?? zk?.groth16_valid_count ?? zk?.groth16ValidCount) ??
      0,
    groth16MedianVerifyUs:
      rawMedianVerifyUs !== null && rawMedianVerifyUs > 0 ? Math.round(rawMedianVerifyUs) : null,
    totalCompressedTxs:
      asNonNegInt(metricsObj?.totalCompressedTxs ?? zk?.total_compressed_txs ?? zk?.totalCompressedTxs) ??
      0,
    poseidonHashesTotal: asNonNegInt(zk?.poseidon_hashes_total ?? zk?.poseidonHashesTotal) ?? 0,
    compressedAccountsIndexed:
      asNonNegInt(
        metricsObj?.indexedCompressedAccounts ??
          zk?.compressed_accounts_indexed ??
          zk?.compressedAccountsIndexed ??
          zk?.accounts_indexed,
      ) ?? 0,
    allRootsMatch: parity.allMatch,
    trees,
    recentTxs,
  };
}

/**
 * Builds the exact Light Protocol / Photon-compatible JSON-RPC 2.0 request served natively by
 * Blood RPC (`getCompressedAccount` or `getCompressedAccountProof`) with zero Photon or Helius.
 */
export function buildCompressedLookupRpcPayload(
  method: ZkLookupMethod,
  rawQuery: string,
): { ok: true; body: Record<string, unknown>; paramKey: "hash" | "address"; value: string } | { ok: false; reason: string } {
  const value = rawQuery.trim();
  if (!value) {
    return { ok: false, reason: "Enter a Base58 or 64-char hex compressed account hash or address." };
  }
  const isHex32 = /^(?:0x)?[0-9a-fA-F]{64}$/.test(value);
  const isBase58Key = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(value);
  if (!isHex32 && !isBase58Key) {
    return {
      ok: false,
      reason: "Invalid identifier: expected a 32-byte Base58 string or 64-character hex digest.",
    };
  }
  const paramKey: "hash" | "address" =
    method === "getCompressedAccountProof" || isHex32 ? "hash" : "address";

  return {
    ok: true,
    paramKey,
    value,
    body: {
      jsonrpc: "2.0",
      id: 1,
      method,
      params: [{ [paramKey]: value }],
    },
  };
}

/**
 * Parses a JSON-RPC 2.0 response from `getCompressedAccount` or `getCompressedAccountProof`.
 */
export function parseCompressedLookupResponse(
  raw: unknown,
  method: ZkLookupMethod,
  latencyMs: number,
  sourceHeader: string | null,
  rpcCallsHeader: string | null,
): ZkLookupParsedResult {
  const obj = asObj(raw);
  const rawJson = JSON.stringify(raw ?? {}, null, 2);

  if (!obj) {
    return {
      ok: false,
      method,
      latencyMs,
      sourceHeader,
      rpcCallsHeader,
      error: "Non-JSON response from RPC endpoint",
      hash: null,
      address: null,
      owner: null,
      lamports: null,
      tree: null,
      leafIndex: null,
      rootSeq: null,
      root: null,
      proofSiblings: [],
      rawJson,
    };
  }

  const rpcErr = asObj(obj.error);
  if (rpcErr) {
    return {
      ok: false,
      method,
      latencyMs,
      sourceHeader,
      rpcCallsHeader,
      error: asStr(rpcErr.message) ?? "JSON-RPC error",
      hash: null,
      address: null,
      owner: null,
      lamports: null,
      tree: null,
      leafIndex: null,
      rootSeq: null,
      root: null,
      proofSiblings: [],
      rawJson,
    };
  }

  const result = asObj(obj.result);
  const value = asObj(result?.value) ?? result;
  if (!value) {
    return {
      ok: true,
      method,
      latencyMs,
      sourceHeader,
      rpcCallsHeader,
      error: null,
      hash: null,
      address: null,
      owner: null,
      lamports: null,
      tree: null,
      leafIndex: null,
      rootSeq: null,
      root: null,
      proofSiblings: [],
      rawJson,
    };
  }

  const rawProof = Array.isArray(value.proof)
    ? value.proof
    : Array.isArray(value.siblings)
      ? value.siblings
      : [];
  const proofSiblings = rawProof
    .map((s) => asStr(s))
    .filter((s): s is string => s !== null);

  return {
    ok: true,
    method,
    latencyMs,
    sourceHeader,
    rpcCallsHeader,
    error: null,
    hash: asStr(value.hash),
    address: asStr(value.address),
    owner: asStr(value.owner),
    lamports: asNonNegInt(value.lamports),
    tree: asStr(value.tree ?? value.merkleTree ?? value.merkle_tree),
    leafIndex: asNonNegInt(value.leafIndex ?? value.leaf_index),
    rootSeq: asNonNegInt(value.rootSeq ?? value.root_seq ?? value.seq),
    root: asStr(value.root),
    proofSiblings,
    rawJson,
  };
}

export function buildZkCurlSnippet(method: ZkLookupMethod, query: string): string {
  const safeVal = query.trim() || "11111111111111111111111111111111";
  const key = method === "getCompressedAccountProof" ? "hash" : "address";
  return `curl -s ${ZK_RPC_ENDPOINT} \\
  -H "Content-Type: application/json" \\
  -d '{"jsonrpc":"2.0","id":1,"method":"${method}","params":[{"${key}":"${safeVal}"}]}'`;
}

// --- PURE_TESTABLE_END ---

const POLL_MS = 3_000;
const SAMPLE_COMPRESSED_HASH = "11111111111111111111111111111111";

export function ZkClient() {
  const [status, setStatus] = useState<ZkStatusSnapshot>(() => normalizeZkStatus(null, null));
  const [paused, setPaused] = useState<boolean>(false);
  const [refreshing, setRefreshing] = useState<boolean>(false);

  const [lookupMethod, setLookupMethod] = useState<ZkLookupMethod>("getCompressedAccountProof");
  const [lookupQuery, setLookupQuery] = useState<string>("");
  const [lookupBusy, setLookupBusy] = useState<boolean>(false);
  const [lookupError, setLookupError] = useState<string | null>(null);
  const [lookupResult, setLookupResult] = useState<ZkLookupParsedResult | null>(null);
  const [copiedCurl, setCopiedCurl] = useState<boolean>(false);

  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(copyTimerRef.current), []);

  const poll = useCallback(async () => {
    setRefreshing(true);
    const fetchJson = async (url: string): Promise<unknown | null> => {
      try {
        const res = await fetch(url, {
          cache: "no-store",
          signal: AbortSignal.timeout(3_000),
        });
        if (!res.ok) return null;
        return await res.json();
      } catch {
        return null;
      }
    };

    const [zkRaw, liveRaw] = await Promise.all([
      fetchJson(ZK_STATUS_API_URL),
      fetchJson(ZK_LIVE_FALLBACK_URL),
    ]);
    setStatus(normalizeZkStatus(zkRaw, liveRaw));
    setRefreshing(false);
  }, []);

  useEffect(() => {
    void poll();
    if (paused) return;
    const id = setInterval(() => {
      if (typeof document !== "undefined" && document.hidden) return;
      void poll();
    }, POLL_MS);
    return () => clearInterval(id);
  }, [paused, poll]);

  const runLookup = useCallback(
    async (methodOverride?: ZkLookupMethod, queryOverride?: string) => {
      const m = methodOverride ?? lookupMethod;
      const q = (queryOverride ?? lookupQuery).trim() || SAMPLE_COMPRESSED_HASH;
      const req = buildCompressedLookupRpcPayload(m, q);
      if (!req.ok) {
        setLookupError(req.reason);
        return;
      }
      setLookupError(null);
      setLookupBusy(true);
      const t0 = performance.now();
      try {
        const res = await fetch(ZK_RPC_ENDPOINT, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(req.body),
          signal: AbortSignal.timeout(5_000),
        });
        const latencyMs = Math.round((performance.now() - t0) * 10) / 10;
        const raw = await res.json().catch(() => null);
        setLookupResult(
          parseCompressedLookupResponse(
            raw,
            m,
            latencyMs,
            res.headers.get("x-blood-source"),
            res.headers.get("x-blood-rpc-calls"),
          ),
        );
      } catch (err) {
        const latencyMs = Math.round((performance.now() - t0) * 10) / 10;
        setLookupResult({
          ok: false,
          method: m,
          latencyMs,
          sourceHeader: null,
          rpcCallsHeader: null,
          error: err instanceof Error ? err.message : "Network error contacting rpc.bloodclient.app",
          hash: null,
          address: null,
          owner: null,
          lamports: null,
          tree: null,
          leafIndex: null,
          rootSeq: null,
          root: null,
          proofSiblings: [],
          rawJson: "{}",
        });
      } finally {
        setLookupBusy(false);
      }
    },
    [lookupMethod, lookupQuery],
  );

  const curlSnippet = useMemo(
    () => buildZkCurlSnippet(lookupMethod, lookupQuery || SAMPLE_COMPRESSED_HASH),
    [lookupMethod, lookupQuery],
  );

  const handleCopyCurl = async () => {
    if (await toClipboard(curlSnippet)) {
      setCopiedCurl(true);
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopiedCurl(false), 1600);
    }
  };

  const parity = useMemo(() => evaluateTreeRootParity(status.trees), [status.trees]);

  const kpiItems = useMemo<ExplorerMetricItem[]>(() => {
    const isLive = status.source === "zk-status";
    const grothSub =
      status.groth16MedianVerifyUs !== null
        ? `${(status.groth16MedianVerifyUs / 1000).toFixed(2)} ms live median · ${count(status.groth16ValidCount)} valid`
        : isLive
          ? `${count(status.groth16ValidCount)} valid · Live verify timing: —`
          : "Awaiting /v1/zk/status";

    const treeValue = !isLive
      ? "—"
      : parity.totalCount === 0
        ? "0 trees"
        : `${parity.matchedCount}/${parity.totalCount} ${parity.allMatch ? "MATCH" : "ROOTS"}`;

    return [
      {
        label: "Live Groth16 Verifications",
        value: isLive ? count(status.groth16VerifiedTotal) : "—",
        sub: grothSub,
        tone: isLive && status.groth16VerifiedTotal > 0 ? "text-up" : "text-bone",
      },
      {
        label: "V2 Poseidon Root Audit (Live)",
        value: treeValue,
        sub:
          parity.totalCount > 0
            ? "computed_root == onchain_root"
            : "No state trees reported by /v1/zk/status",
        tone:
          parity.totalCount > 0
            ? parity.allMatch
              ? "text-up"
              : "text-[#fbbf24]"
            : "text-white/60",
      },
      {
        label: "Indexed Compressed Accounts",
        value: isLive ? count(status.compressedAccountsIndexed) : "—",
        sub: isLive
          ? `${count(status.totalCompressedTxs)} compressed txs · Slot ${status.indexedSlot > 0 ? `#${count(status.indexedSlot)}` : "—"}`
          : "Awaiting /v1/zk/status stream",
      },
      {
        label: "External Photon / Helius Calls",
        value: isLive ? `${status.externalPhotonCalls + status.externalHeliusCalls}` : "—",
        sub: "100% sovereign Blood SVM + sol_poseidon",
        tone:
          isLive && status.externalPhotonCalls + status.externalHeliusCalls === 0
            ? "text-up"
            : "text-[#fbbf24]",
      },
    ];
  }, [status, parity]);

  return (
    <div className="space-y-6">
      {/* Header */}
      <header className="border-b border-white/10 pb-5">
        <div className="flex flex-wrap items-baseline justify-between gap-4">
          <div className="min-w-0">
            <p className="font-mono text-[12px] font-semibold uppercase tracking-[0.08em] text-accent">
              Pure-Blood BN254 Groth16 · Zero-Photon · Light Protocol V2 Poseidon
            </p>
            <h1 className="mt-2 font-display text-[clamp(1.9rem,3.6vw,2.9rem)] leading-[1.06] text-bone">
              ZK-Compression Observatory
            </h1>
            <p className="mt-2.5 max-w-[68ch] text-[15px] leading-relaxed text-white/65">
              Native Light Protocol indexing and{" "}
              <code className="font-mono text-[13.5px] text-bone">128B</code> BN254 Groth16
              compressed proof verification straight from Blood&apos;s mainnet shred stream — zero
              Helius, zero Photon indexer dependency.
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              onClick={() => setPaused((p) => !p)}
              className="inline-flex h-9 items-center gap-1.5 rounded-[8px] border border-white/15 bg-white/[0.03] px-3 text-[13px] font-semibold text-white/80 transition-colors hover:border-white/30 hover:text-white"
            >
              {paused ? <Play size={14} weight="fill" /> : <Pause size={14} weight="fill" />}
              <span>{paused ? "Resume" : "Pause"}</span>
            </button>
            <button
              type="button"
              onClick={() => void poll()}
              className="inline-flex h-9 items-center gap-1.5 rounded-[8px] border border-white/15 bg-white/[0.03] px-3 text-[13px] font-semibold text-white/80 transition-colors hover:border-white/30 hover:text-white"
            >
              <ArrowClockwise size={14} weight="bold" className={refreshing ? "animate-spin" : ""} />
              <span>Refresh</span>
            </button>
          </div>
        </div>
      </header>

      {/* Top KPI Strip (Strictly Live Mainnet Telemetry from /v1/zk/status) */}
      <ExplorerMetricStrip items={kpiItems} />

      {/* Canonical V2 Poseidon State Tree Root Audit */}
      <ExplorerSection
        title="Live Mainnet State Tree Root Audit (computed_root == onchain_root)"
        right={
          <span className="font-mono text-[12px] text-white/55">
            {status.source === "zk-status"
              ? `Live /v1/zk/status · ${status.trees.length} trees`
              : "Awaiting /v1/zk/status"}
          </span>
        }
        bodyClassName="overflow-x-auto"
      >
        {status.trees.length > 0 ? (
          <table className="w-full min-w-[760px] border-collapse text-left text-[13px]">
            <thead>
              <tr className="border-b border-white/10 bg-white/[0.02] font-mono text-[12px] uppercase tracking-[0.05em] text-white/50">
                <th className="px-4 py-2.5">State Tree</th>
                <th className="px-4 py-2.5">Depth / Seq</th>
                <th className="px-4 py-2.5">Blood computed_root (sol_poseidon)</th>
                <th className="px-4 py-2.5">Mainnet onchain_root</th>
                <th className="px-4 py-2.5 text-right">Audit</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-white/8">
              {status.trees.map((t) => {
                const hasRoots = t.computedRoot !== "—" && t.onchainRoot !== "—";
                const statusLabel = !hasRoots
                  ? t.rootSource === "not_in_state_db"
                    ? "NOT IN STATE DB"
                    : "NO ROOT YET"
                  : t.rootMatch
                    ? "EXACT MATCH"
                    : "MISMATCH";
                const statusTone = !hasRoots
                  ? "text-white/50"
                  : t.rootMatch
                    ? "text-up"
                    : "text-down";

                return (
                  <tr key={t.tree}>
                    <td className="px-4 py-3">
                      <p className="font-semibold text-bone">{t.label}</p>
                      <div className="mt-0.5 flex items-center gap-1.5">
                        <span className="font-mono text-[12px] text-white/55">
                          {short(t.tree, 6)}
                        </span>
                        <CopyHashButton value={t.tree} />
                      </div>
                    </td>
                    <td className="px-4 py-3 font-mono text-[12px] tabular-nums text-white/70">
                      {t.height !== null ? `H=${t.height}` : "H=—"} · seq{" "}
                      {t.seq !== null ? count(t.seq) : "—"}
                      <p className="text-[12px] text-white/45">
                        {t.leaves !== null ? `${count(t.leaves)} leaves` : "— leaves"}
                      </p>
                    </td>
                    <td className="px-4 py-3 font-mono text-[12px] text-bone">
                      {t.computedRoot.length > 26 ? short(t.computedRoot, 8) : t.computedRoot}
                    </td>
                    <td className="px-4 py-3 font-mono text-[12px] text-white/75">
                      {t.onchainRoot.length > 26 ? short(t.onchainRoot, 8) : t.onchainRoot}
                    </td>
                    <td className="px-4 py-3 text-right font-mono text-[12px] font-bold">
                      <span className={statusTone}>{statusLabel}</span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        ) : (
          <div className="px-4 py-8 text-center">
            <p className="font-mono text-[13px] font-semibold text-bone">
              No live Merkle state trees returned by /v1/zk/status yet
            </p>
            <p className="mx-auto mt-1.5 max-w-[60ch] text-[13px] leading-relaxed text-white/55">
              State tree pubkeys, sequence numbers, and roots appear here strictly from live
              StateDb snapshots when <code className="font-mono text-bone">/v1/zk/status</code>{" "}
              is reachable.
            </p>
          </div>
        )}
      </ExplorerSection>

      {/* Offline SVM Unit-Benchmark & Protocol Spec Reference (Explicitly Non-Live) */}
      <ExplorerSection
        title="Offline SVM Cryptographic Spec & Unit-Benchmark Harness (Non-Live)"
        right={
          <span className="font-mono text-[12px] text-white/55">
            Offline unit benchmarks · Not live mainnet telemetry
          </span>
        }
        bodyClassName="p-4"
      >
        <div className="grid grid-cols-1 gap-px border border-white/10 bg-white/10 sm:grid-cols-2 lg:grid-cols-4">
          <div className="bg-panel px-3.5 py-3">
            <p className="text-[12px] text-white/50">Compressed Groth16 Proof</p>
            <p className="mt-1 font-mono text-[14px] font-semibold tabular-nums text-bone">
              {GROTH16_COMPRESSED_PROOF_BYTES} B (G1 + G2 + G1)
            </p>
            <p className="mt-0.5 font-mono text-[12px] text-white/50">
              Uncompressed: {GROTH16_UNCOMPRESSED_PROOF_BYTES} B
            </p>
          </div>
          <div className="bg-panel px-3.5 py-3">
            <p className="text-[12px] text-white/50">BN254 Pairing Engine</p>
            <p className="mt-1 font-mono text-[14px] font-semibold text-bone">
              sol_alt_bn128_pairing
            </p>
            <p className="mt-0.5 font-mono text-[12px] text-white/50">
              Pure-Blood Optimal Ate (0 external RPC)
            </p>
          </div>
          <div className="bg-panel px-3.5 py-3">
            <p className="text-[12px] text-white/50">Merkle Hash Primitive</p>
            <p className="mt-1 font-mono text-[14px] font-semibold text-bone">
              sol_poseidon (BN254 Fr)
            </p>
            <p className="mt-0.5 font-mono text-[12px] text-white/50">
              12 widths · Light V2 root verification
            </p>
          </div>
          <div className="bg-panel px-3.5 py-3">
            <p className="text-[12px] text-white/50">Offline Benchmark Harness</p>
            <p className="mt-1 font-mono text-[14px] font-semibold text-bone">
              svm/groth16_tests.blood
            </p>
            <p className="mt-0.5 font-mono text-[12px] text-white/50">
              Live timings come strictly from /v1/zk/status
            </p>
          </div>
        </div>
      </ExplorerSection>

      {/* Interactive Compressed Account Lookup (getCompressedAccount / getCompressedAccountProof) */}
      <ExplorerSection
        title="Interactive Compressed Account Lookup (Zero-Photon JSON-RPC 2.0)"
        right={
          <span className="font-mono text-[12px] font-semibold text-up">
            Tier 1: L1_POSEIDON_MERKLE_PROOF
          </span>
        }
        bodyClassName="p-4 space-y-4"
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div role="tablist" aria-label="Compressed RPC method" className="flex flex-wrap gap-2">
            {(["getCompressedAccountProof", "getCompressedAccount"] as const).map((m) => {
              const active = lookupMethod === m;
              return (
                <button
                  key={m}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => setLookupMethod(m)}
                  className={`inline-flex h-9 items-center rounded-[8px] border px-3.5 font-mono text-[12.5px] font-semibold transition-colors ${
                    active
                      ? "border-blood bg-blood/18 text-bone"
                      : "border-white/12 bg-white/[0.02] text-white/70 hover:border-white/25 hover:text-white"
                  }`}
                >
                  {m}
                </button>
              );
            })}
          </div>
          <span className="font-mono text-[12px] text-white/55">
            POST {ZK_RPC_ENDPOINT} · Light System {short(LIGHT_SYSTEM_PROGRAM_ID, 4)}
          </span>
        </div>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            void runLookup();
          }}
          className="flex flex-col gap-2 sm:flex-row"
        >
          <div className="relative flex-1">
            <MagnifyingGlass
              size={15}
              weight="bold"
              className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-white/40"
            />
            <input
              type="text"
              value={lookupQuery}
              onChange={(e) => setLookupQuery(e.target.value)}
              placeholder={
                lookupMethod === "getCompressedAccountProof"
                  ? "Enter compressed account hash (Base58 or 64-char hex)"
                  : "Enter compressed account address or hash (Base58 / hex)"
              }
              className="h-9 w-full rounded-[8px] border border-white/15 bg-ink pl-9 pr-3 font-mono text-[12.5px] text-bone placeholder:text-white/35 focus:border-blood focus:outline-none"
            />
          </div>
          <button
            type="submit"
            disabled={lookupBusy}
            className="inline-flex h-9 shrink-0 items-center justify-center rounded-[8px] border border-blood bg-blood px-4 text-[13px] font-semibold text-white transition-colors hover:bg-[#b71923] disabled:opacity-50"
          >
            {lookupBusy ? "Querying Blood RPC…" : "Query Live"}
          </button>
        </form>

        {lookupError && (
          <p className="font-mono text-[12px] text-down">{lookupError}</p>
        )}

        {lookupResult && (
          <div className="space-y-3 border border-white/10 bg-ink/80 p-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/8 pb-2.5 font-mono text-[12px]">
              <span className={lookupResult.ok ? "font-bold text-up" : "font-bold text-[#fbbf24]"}>
                {lookupResult.ok ? `${lookupResult.method} OK` : lookupResult.error ?? "RPC Notice"}
              </span>
              <span className="tabular-nums text-white/55">
                {lookupResult.latencyMs} ms · source {lookupResult.sourceHeader ?? "blood-rpc"} ·{" "}
                {lookupResult.rpcCallsHeader ?? "0"} external RPC
              </span>
            </div>

            {(lookupResult.root || lookupResult.tree || lookupResult.proofSiblings.length > 0) && (
              <dl className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                <div>
                  <dt className="text-[12px] text-white/45">State Tree</dt>
                  <dd className="mt-0.5 truncate font-mono text-[12px] text-bone">
                    {lookupResult.tree ?? "—"}
                  </dd>
                </div>
                <div>
                  <dt className="text-[12px] text-white/45">Poseidon Root</dt>
                  <dd className="mt-0.5 truncate font-mono text-[12px] text-bone">
                    {lookupResult.root ?? "—"}
                  </dd>
                </div>
                <div>
                  <dt className="text-[12px] text-white/45">Leaf Index / Siblings</dt>
                  <dd className="mt-0.5 font-mono text-[12px] tabular-nums text-up">
                    #{lookupResult.leafIndex ?? "—"} · {lookupResult.proofSiblings.length} BN254 Fr nodes
                  </dd>
                </div>
              </dl>
            )}

            <pre className="max-h-[240px] overflow-auto bg-panel/80 p-3 font-mono text-[12px] leading-relaxed text-white/80">
              <code>{lookupResult.rawJson}</code>
            </pre>
          </div>
        )}

        {/* Copyable curl snippet */}
        <div className="border border-white/10 bg-ink">
          <div className="flex items-center justify-between border-b border-white/8 px-3.5 py-2">
            <span className="font-mono text-[12px] uppercase tracking-[0.06em] text-white/50">
              Direct Blood RPC Query (Zero Photon · Zero API Key)
            </span>
            <button
              type="button"
              onClick={() => void handleCopyCurl()}
              className="inline-flex h-7 items-center gap-1.5 rounded-[7px] border border-white/15 bg-white/[0.03] px-2.5 text-[12px] font-medium text-white/75 transition-colors hover:border-white/30 hover:text-white"
            >
              {copiedCurl ? <Check size={12} weight="bold" className="text-up" /> : <Copy size={12} weight="bold" />}
              <span>{copiedCurl ? "Copied" : "Copy curl"}</span>
            </button>
          </div>
          <pre className="overflow-x-auto px-3.5 py-3 font-mono text-[12px] leading-relaxed text-white/85">
            <code>{curlSnippet}</code>
          </pre>
        </div>
      </ExplorerSection>

      {/* Live Light Protocol Compressed Transaction Feed */}
      <ExplorerSection
        title="Live Light Protocol Compressed Transaction Feed"
        right={
          <span className="font-mono text-[12px] text-white/55">
            Program {short(LIGHT_COMPRESSED_TOKEN_PROGRAM_ID, 4)} · BN254 Groth16 128B
          </span>
        }
        bodyClassName="overflow-x-auto"
      >
        {status.recentTxs.length > 0 ? (
          <table className="w-full min-w-[720px] border-collapse text-left text-[13px]">
            <thead>
              <tr className="border-b border-white/10 bg-white/[0.02] font-mono text-[12px] uppercase tracking-[0.05em] text-white/50">
                <th className="px-4 py-2.5">Slot</th>
                <th className="px-4 py-2.5">Signature</th>
                <th className="px-4 py-2.5">Instruction</th>
                <th className="px-4 py-2.5">Ix / Accounts</th>
                <th className="px-4 py-2.5">Groth16 Verify</th>
                <th className="px-4 py-2.5 text-right">Proof Tier</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-white/8">
              {status.recentTxs.map((tx) => (
                <tr key={tx.signature}>
                  <td className="px-4 py-2.5 font-mono text-[12px] tabular-nums text-white/75">
                    <Link
                      href={`/explorer/block/${tx.slot}`}
                      className="hover:text-accent"
                    >
                      #{count(tx.slot)}
                    </Link>
                  </td>
                  <td className="px-4 py-2.5 font-mono text-[12px] text-bone">
                    <Link
                      href={`/explorer/tx/${tx.signature}`}
                      className="hover:text-accent"
                    >
                      {short(tx.signature, 8)}
                    </Link>
                  </td>
                  <td className="px-4 py-2.5 font-mono text-[12px] text-white/80">
                    {tx.operation}
                  </td>
                  <td className="px-4 py-2.5 font-mono text-[12px] tabular-nums text-white/70">
                    {tx.inputs} ix / {tx.outputs} accts
                  </td>
                  <td className="px-4 py-2.5 font-mono text-[12px] tabular-nums text-up">
                    {tx.groth16Bytes !== null ? `${tx.groth16Bytes}B` : "—"}
                    {tx.verifyUs !== null ? ` · ${(tx.verifyUs / 1000).toFixed(2)} ms` : ""}
                  </td>
                  <td className="px-4 py-2.5 text-right font-mono text-[12px] font-semibold">
                    <span className={tx.verified ? "text-up" : "text-down"}>
                      {tx.verified ? "L1_POSEIDON_MERKLE_PROOF" : "REJECTED"}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <div className="px-4 py-8 text-center">
            <p className="font-mono text-[13px] font-semibold text-bone">
              0 live Light Protocol compressed transactions observed yet
            </p>
            <p className="mx-auto mt-1.5 max-w-[60ch] text-[13px] leading-relaxed text-white/55">
              Blood SVM verifies 128-byte BN254 Groth16 proofs via Pure-Blood{" "}
              <code className="font-mono text-bone">sol_alt_bn128_pairing</code> and audits every
              V2 state tree root via{" "}
              <code className="font-mono text-bone">sol_poseidon</code> (zero Photon / zero
              Helius). Compare against raw L1 account attestations on{" "}
              <Link href="/verify-rpc" className="font-semibold text-accent hover:underline">
                /verify-rpc
              </Link>
              .
            </p>
          </div>
        )}
      </ExplorerSection>
    </div>
  );
}
