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
import { atNode } from "@/lib/door";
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
  treeVersion: "v1" | "v2" | null;
  kind: "StateV1" | "AddressV1" | "StateV2" | "AddressV2";
  height: number | null;
  canopyDepth: number | null;
  seq: number | null;
  leaves: number | null;
  presentInStateDb: boolean;
  rootSource: string | null;
  computedRoot: string | null;
  onchainRoot: string | null;
  onchainRootHex: string | null;
  rootMatch: boolean | null;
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

function formatTreeLabel(
  explicitLabel: string | null,
  rawName: string | null,
  kind: PoseidonTreeAudit["kind"],
  idx: number,
): string {
  if (explicitLabel) return explicitLabel;
  if (rawName) {
    const key = rawName.toLowerCase();
    if (key === "v1_state_tree_1") return "Light V1 State Tree #1";
    if (key === "v1_state_tree_2") return "Light V1 State Tree #2";
    if (key === "v1_address_tree_1") return "Light V1 Address Tree #1";
    if (key === "v2_address_tree_1") return "Light V2 Batched Address Tree";
    if (key === "v2_state_tree_1") return "Light V2 Batched State Tree";
    return rawName;
  }
  return `Light ${kind} #${idx + 1}`;
}

/**
 * Evaluates independent Poseidon tree parity (`computed_root == onchain_root`).
 * Never reports a match unless `computedRoot` is genuinely non-null and independently computed.
 */
export function evaluateTreeRootParity(trees: readonly PoseidonTreeAudit[]): {
  matchedCount: number;
  auditedCount: number;
  onchainCount: number;
  totalCount: number;
  allMatch: boolean;
} {
  const totalCount = trees.length;
  let matchedCount = 0;
  let auditedCount = 0;
  let onchainCount = 0;
  for (const t of trees) {
    const hasOnchain = t.onchainRoot !== null && t.onchainRoot !== "—";
    const hasComputed = t.computedRoot !== null && t.computedRoot !== "—";
    if (hasOnchain) {
      onchainCount += 1;
    }
    if (hasComputed) {
      auditedCount += 1;
      if (hasOnchain && t.rootMatch === true && t.computedRoot === t.onchainRoot) {
        matchedCount += 1;
      }
    }
  }
  return {
    matchedCount,
    auditedCount,
    onchainCount,
    totalCount,
    allMatch: totalCount > 0 && auditedCount === totalCount && matchedCount === totalCount,
  };
}

/**
 * Normalizes `/v1/zk/status` JSON payloads strictly from live API data.
 * Never copies `onchainRoot` into `computedRoot` and never fabricates matches,
 * tree counters, or synthetic Groth16 timings.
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

          const onchainRoot = asStr(rec.onchainRoot ?? rec.onchain_root ?? rec.root);
          const onchainRootHex = asStr(
            rec.onchainRootHex ?? rec.onchain_root_hex ?? rec.rootHex ?? rec.root_hex,
          );
          // Strictly read independently computed root — NEVER copy onchainRoot into computedRoot.
          const computedRoot = asStr(rec.computedRoot ?? rec.computed_root);

          const kindRaw = (asStr(rec.kind ?? rec.type) ?? "state").toLowerCase();
          const versionRaw = asStr(rec.treeVersion ?? rec.tree_version)?.toLowerCase() ?? null;
          const treeVersion: PoseidonTreeAudit["treeVersion"] =
            versionRaw === "v1" || versionRaw === "v2"
              ? versionRaw
              : kindRaw.includes("v1")
                ? "v1"
                : kindRaw.includes("v2")
                  ? "v2"
                  : null;

          const isAddress = kindRaw.includes("addr");
          const kind: PoseidonTreeAudit["kind"] = isAddress
            ? treeVersion === "v1"
              ? "AddressV1"
              : "AddressV2"
            : treeVersion === "v1"
              ? "StateV1"
              : "StateV2";

          const hasIndependentComparison = computedRoot !== null && onchainRoot !== null;
          const explicitMatch =
            typeof rec.rootMatches === "boolean"
              ? rec.rootMatches
              : typeof rec.root_matches === "boolean"
                ? rec.root_matches
                : typeof rec.rootMatch === "boolean"
                  ? rec.rootMatch
                  : typeof rec.root_match === "boolean"
                    ? rec.root_match
                    : null;
          const rootMatch: boolean | null = hasIndependentComparison
            ? (explicitMatch ?? true) && computedRoot === onchainRoot
            : null;

          const presentInStateDb =
            typeof rec.presentInStateDb === "boolean"
              ? rec.presentInStateDb
              : typeof rec.present_in_state_db === "boolean"
                ? rec.present_in_state_db
                : onchainRoot !== null;

          return {
            tree,
            label: formatTreeLabel(asStr(rec.label), asStr(rec.name), kind, idx),
            treeVersion,
            kind,
            height: asPosInt(rec.height ?? rec.depth),
            canopyDepth: asNonNegInt(rec.canopyDepth ?? rec.canopy_depth),
            seq: asNonNegInt(rec.seq ?? rec.root_seq ?? rec.rootSeq ?? rec.sequence_number),
            leaves: asNonNegInt(
              rec.leafCount ?? rec.leaf_count ?? rec.leaves ?? rec.nextIndex ?? rec.next_index,
            ),
            presentInStateDb,
            rootSource: asStr(rec.rootSource ?? rec.root_source),
            computedRoot,
            onchainRoot,
            onchainRootHex,
            rootMatch,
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
const CURL_PLACEHOLDER_HASH = "11111111111111111111111111111111";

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
        const res = await fetch(atNode(url), {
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
    const newest = normalizeZkStatus(zkRaw, liveRaw);
    setStatus((had) => (newest.source !== "zk-status" && had.source === "zk-status" ? had : newest));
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
      const q = (queryOverride ?? lookupQuery).trim();
      const req = buildCompressedLookupRpcPayload(m, q);
      if (!req.ok) {
        setLookupError(req.reason);
        return;
      }
      setLookupError(null);
      setLookupBusy(true);
      const t0 = performance.now();
      try {
        const res = await fetch(atNode(ZK_RPC_ENDPOINT), {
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
          error: err instanceof Error ? err.message : "There is no answer right now.",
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
    () => buildZkCurlSnippet(lookupMethod, lookupQuery || CURL_PLACEHOLDER_HASH),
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
  const hasIndependentAudit = parity.auditedCount > 0;

  const kpiItems = useMemo<ExplorerMetricItem[]>(() => {
    const isLive = status.source === "zk-status";
    const grothSub =
      status.groth16MedianVerifyUs !== null
        ? `${(status.groth16MedianVerifyUs / 1000).toFixed(2)} ms median · ${count(status.groth16ValidCount)} valid`
        : isLive
          ? `${count(status.groth16ValidCount)} valid · ${GROTH16_COMPRESSED_PROOF_BYTES}B BN254 Groth16`
          : undefined;

    const v1Count = status.trees.filter((t) => t.treeVersion === "v1").length;
    const v2Count = status.trees.filter((t) => t.treeVersion === "v2").length;

    const treeLabel = hasIndependentAudit
      ? "Poseidon Root Audit (Live)"
      : "On-Chain Light Trees";

    const treeValue = !isLive
      ? "—"
      : parity.totalCount === 0
        ? "0 trees"
        : hasIndependentAudit
          ? `${parity.matchedCount}/${parity.auditedCount} ${parity.allMatch ? "MATCH" : "AUDITED"}`
          : `${parity.onchainCount}/${parity.totalCount} PARSED`;

    const treeSub = !isLive
      ? undefined
      : parity.totalCount === 0
        ? undefined
        : hasIndependentAudit
          ? "Independent computed_root vs onchain_root"
          : `${v1Count} V1 · ${v2Count} V2`;

    const treeTone =
      parity.totalCount === 0
        ? "text-white/60"
        : hasIndependentAudit
          ? parity.allMatch
            ? "text-up"
            : "text-[#fbbf24]"
          : parity.onchainCount > 0
            ? "text-up"
            : "text-white/60";

    // What nobody has asked for yet makes room for what the trees say themselves.
    const leaves = status.trees.reduce((sum, t) => sum + (t.kind.startsWith("State") ? (t.leaves ?? 0) : 0), 0);
    const updates = status.trees.reduce((sum, t) => sum + (t.seq ?? 0), 0);

    return [
      status.groth16VerifiedTotal > 0
        ? {
            label: "Live Groth16 Verifications",
            value: count(status.groth16VerifiedTotal),
            sub: grothSub,
            tone: "text-up",
          }
        : {
            label: "Compressed Leaves",
            value: leaves > 0 ? count(leaves) : "—",
            sub: "In the state trees",
          },
      {
        label: treeLabel,
        value: treeValue,
        sub: treeSub,
        tone: treeTone,
      },
      status.compressedAccountsIndexed > 0
        ? {
            label: "Indexed Compressed Accounts",
            value: count(status.compressedAccountsIndexed),
            sub: `${count(status.totalCompressedTxs)} compressed txs`,
          }
        : {
            label: "Root Updates",
            value: updates > 0 ? count(updates) : "—",
            sub: status.indexedSlot > 0 ? `Slot #${count(status.indexedSlot)}` : undefined,
          },
      {
        label: "External Indexer Calls",
        value: isLive ? `${status.externalPhotonCalls + status.externalHeliusCalls}` : "—",
        sub: "All from Blood's own state",
        tone:
          isLive && status.externalPhotonCalls + status.externalHeliusCalls === 0
            ? "text-up"
            : "text-[#fbbf24]",
      },
    ];
  }, [status, parity, hasIndependentAudit]);

  return (
    <div className="space-y-6">
      {/* Header */}
      <header className="border-b border-white/10 pb-5">
        <div className="flex flex-wrap items-baseline justify-between gap-4">
          <div className="min-w-0">
            <p className="font-mono text-[12px] font-semibold uppercase tracking-[0.08em] text-accent">
              Pure-Blood BN254 Groth16 · Zero-Photon · Light Protocol V1 &amp; V2 Poseidon
            </p>
            <h1 className="mt-2 font-display text-[clamp(1.9rem,3.6vw,2.9rem)] leading-[1.06] text-bone">
              ZK-Compression Observatory
            </h1>
            <p className="mt-2.5 max-w-[68ch] text-[15px] leading-relaxed text-white/65">
              Native Light Protocol V1 concurrent and V2 BatchMta state inspection alongside{" "}
              <code className="font-mono text-[13.5px] text-bone">128B</code> BN254 Groth16
              compressed proof verification directly from Blood&apos;s mainnet StateDb — zero
              Helius, zero Photon dependency.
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

      {/* Live On-Chain Light Protocol V1 & V2 Merkle Trees */}
      {status.trees.length > 0 && (
        <ExplorerSection
          title="Mainnet Light Protocol Merkle Trees (V1 Concurrent & V2 BatchMta)"
          right={
            <span className="font-mono text-[12px] text-white/55">
              /v1/zk/status · {status.trees.length} trees
            </span>
          }
          bodyClassName="overflow-x-auto"
        >
          <table className="w-full min-w-[780px] border-collapse text-left text-[13px]">
            <thead>
              <tr className="border-b border-white/10 bg-white/[0.02] font-mono text-[12px] uppercase tracking-[0.05em] text-white/50">
                <th className="px-4 py-2.5">Tree</th>
                <th className="px-4 py-2.5">Version</th>
                <th className="px-4 py-2.5">Height</th>
                <th className="px-4 py-2.5">Leaves (next_index)</th>
                <th className="px-4 py-2.5">Seq</th>
                <th className="px-4 py-2.5">On-Chain Poseidon Root</th>
                {hasIndependentAudit && (
                  <>
                    <th className="px-4 py-2.5">Computed Root</th>
                    <th className="px-4 py-2.5 text-right">Audit</th>
                  </>
                )}
              </tr>
            </thead>
            <tbody className="divide-y divide-white/8">
              {status.trees.map((t) => {
                const versionDisplay =
                  t.treeVersion === "v1"
                    ? "V1"
                    : t.treeVersion === "v2"
                      ? "V2"
                      : "—";
                const kindDisplay = t.kind.startsWith("Address") ? "Address" : "State";
                const hasIndependentPair = t.computedRoot !== null && t.onchainRoot !== null;
                const auditLabel = !hasIndependentPair
                  ? "—"
                  : t.rootMatch
                    ? "EXACT MATCH"
                    : "MISMATCH";
                const auditTone = !hasIndependentPair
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
                    <td className="px-4 py-3 font-mono text-[12px] text-bone">
                      <span className="font-semibold">{versionDisplay}</span>
                      <p className="text-[12px] text-white/50">{kindDisplay}</p>
                    </td>
                    <td className="px-4 py-3 font-mono text-[12px] tabular-nums text-white/80">
                      {t.height !== null ? `H=${t.height}` : "—"}
                      {t.canopyDepth !== null && (
                        <p className="text-[12px] text-white/45">canopy {t.canopyDepth}</p>
                      )}
                    </td>
                    <td className="px-4 py-3 font-mono text-[12px] tabular-nums text-bone">
                      {t.leaves !== null ? count(t.leaves) : "—"}
                    </td>
                    <td className="px-4 py-3 font-mono text-[12px] tabular-nums text-white/75">
                      {t.seq !== null ? count(t.seq) : "—"}
                    </td>
                    <td className="px-4 py-3 font-mono text-[12px] text-white/85">
                      {t.onchainRoot !== null ? (
                        <div className="flex items-center gap-1.5">
                          <span>
                            {t.onchainRoot.length > 26 ? short(t.onchainRoot, 8) : t.onchainRoot}
                          </span>
                          <CopyHashButton value={t.onchainRoot} />
                        </div>
                      ) : (
                        <span className="text-white/45">—</span>
                      )}
                    </td>
                    {hasIndependentAudit && (
                      <>
                        <td className="px-4 py-3 font-mono text-[12px] text-bone">
                          {t.computedRoot !== null
                            ? t.computedRoot.length > 26
                              ? short(t.computedRoot, 8)
                              : t.computedRoot
                            : "—"}
                        </td>
                        <td className="px-4 py-3 text-right font-mono text-[12px] font-bold">
                          <span className={auditTone}>{auditLabel}</span>
                        </td>
                      </>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </ExplorerSection>
      )}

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
            POST {atNode(ZK_RPC_ENDPOINT)} · Light System {short(LIGHT_SYSTEM_PROGRAM_ID, 4)}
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

      {/* Live Light Protocol Compressed Transaction Feed (only shown when real txs exist) */}
      {status.recentTxs.length > 0 && (
        <ExplorerSection
          title="Live Light Protocol Compressed Transaction Feed"
          right={
            <span className="font-mono text-[12px] text-white/55">
              Program {short(LIGHT_COMPRESSED_TOKEN_PROGRAM_ID, 4)} · BN254 Groth16 128B
            </span>
          }
          bodyClassName="overflow-x-auto"
        >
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
        </ExplorerSection>
      )}
    </div>
  );
}
