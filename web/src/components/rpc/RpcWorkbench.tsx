"use client";

import { ArrowUpRight, Check, Copy, Pause, Play, Trash } from "@phosphor-icons/react";
import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  CopyHashButton,
  ExplorerSection,
} from "@/components/explorer/ExplorerParts";
import { RpcBenchmark } from "@/components/rpc/RpcBenchmark";
import {
  type BloodStateSnapshot,
  getBloodStateSnapshot,
  isBloodSocketOpen,
  subscribeBloodState,
} from "@/lib/blood-socket";
import { toClipboard } from "@/lib/clipboard";
import type { ExplorerOverviewData } from "@/lib/explorer-read";
import { count } from "@/lib/format";
import { age } from "@/lib/money";
import {
  type StreamEvent,
  type StreamMode,
  useBloodStream,
} from "@/lib/use-blood-stream";

const RPC_ENDPOINT =
  (typeof process !== "undefined" && process.env.NEXT_PUBLIC_RPC_URL?.trim()) ||
  "https://rpc.bloodclient.app";
const FALLBACK_RPC_ENDPOINT = "/api/rpc";
const RPC_ENDPOINT_HOST = (() => {
  try {
    return new URL(RPC_ENDPOINT).host || "rpc.bloodclient.app";
  } catch {
    return "rpc.bloodclient.app";
  }
})();
const WS_ENDPOINT =
  (typeof process !== "undefined" && process.env.NEXT_PUBLIC_WS_URL?.trim()) ||
  "wss://rpc.bloodclient.app/ws";
const DIRECT_API_BASE = RPC_ENDPOINT.replace(/\/+$/, "");
const SSE_PATH = "/api/stream";
const DEFAULT_BLOOD_MINT = "SNKYX2Lf3g146FMDXri48Cqi9cWi3SStbno74Ndpump";
const DEFAULT_BLOOD_WALLET = "PLaT9j1G4fh8iKeeevYCtmSy6yt1ZTdRCmDgjd9QAeE";
const FALLBACK_POLL_MS = 5_000;
const WS_PUSH_FRESH_MS = 10_000;
const OVERVIEW_POLL_MS = 30_000;
const SCHEDULE_POLL_MS = 30_000;
const MAX_STREAM_ROWS = 14;
const MOBILE_STREAM_ROWS = 7;
const MOBILE_MATRIX_ROWS = 8;
const DESKTOP_MATRIX_ROWS = 12;
const FEE_BAR_SLOTS = 30;
const CU_SAMPLE = 200_000;

interface CourierTale {
  called: number;
  opened: number;
  strangers: number;
  silent: number;
  taken: number;
  read: number;
  over: number;
}

interface ProphetTelemetry {
  epoch: number;
  turns: number;
  strict: boolean;
  updates: number;
  hits: number;
  misses: number;
  strict_rejects: number;
  fallback_hunts: number;
  prewarmed: number;
  prewarm_hits: number;
  forward_fanouts: number;
  upcoming_warm: number;
  last_ms: number;
}

interface ScheduleTelemetry {
  ok: boolean;
  epoch: number;
  strict: boolean;
  accuracyBps: number | null;
  activeValidators: number;
  nodeTurns: number;
  nodeHits: number;
}

interface LiveTelemetry {
  slot: number;
  nodes: number;
  passed: number;
  missed: number;
  rtt: number;
  courier: CourierTale | null;
  prophet: ProphetTelemetry | null;
}

interface FeeSlotPoint {
  slot: number;
  p50: number;
  p90: number | null;
  paidTxs: number | null;
}

interface NormalizedTier {
  microLamportsPerCu: number;
  solPer200kCu: number;
}

interface NormalizedFees {
  slot: number | null;
  samples: number | null;
  p25: NormalizedTier | null;
  p50: NormalizedTier | null;
  p75: NormalizedTier | null;
  p90: NormalizedTier | null;
  p99: NormalizedTier | null;
  history: FeeSlotPoint[];
  accounts: number | null;
  source: string | null;
}

type PresetKey =
  | "getLatestBlockhash"
  | "getPriorityFeeEstimate"
  | "getRecentPrioritizationFees"
  | "getTipAccounts"
  | "getTipFloor"
  | "getProgramAccountsV2"
  | "getTokenLargestAccounts"
  | "getAsset"
  | "getBalance"
  | "getSlot"
  | "getMinimumBalanceForRentExemption"
  | "getGenesisHash"
  | "getSlotLeader"
  | "getSlotLeaders"
  | "getLeaderSchedule"
  | "getVoteAccounts"
  | "getBlockTime"
  | "getBlocks"
  | "getBlocksWithLimit"
  | "getFirstAvailableBlock"
  | "minimumLedgerSlot"
  | "getHighestSnapshotSlot"
  | "getTransactionCount"
  | "getEpochSchedule"
  | "getInflationRate"
  | "getSupply"
  | "getClusterNodes"
  | "getRecentPerformanceSamples"
  | "getStakeMinimumDelegation"
  | "getIdentity"
  | "blood_getFundingAncestry"
  | "sendTransaction";

interface RpcResponseState {
  status: number | null;
  statusText: string;
  latencyMs: number | null;
  serverLatencyMs: string | null;
  source: string | null;
  rpcCalls: string | null;
  body: string;
  error: string | null;
}

type SnippetKey = "web3" | "jito" | "curl" | "ws" | "das";

interface MethodMatrixRow {
  method: string;
  note?: string;
  engine: string;
  detail?: string;
  cost: "Local NVMe" | "Blood-first" | "Fallback";
  preset?: PresetKey;
}

const METHOD_MATRIX: readonly MethodMatrixRow[] = [
  { method: "getSlot", note: "finalized", engine: "Blood Node · P2P", cost: "Local NVMe", preset: "getSlot" },
  { method: "getBlockHeight", note: "finalized", engine: "Blood Node + SVM", cost: "Local NVMe" },
  { method: "getHealth", engine: "Blood Node", cost: "Local NVMe" },
  { method: "getVersion", engine: "Blood Node", cost: "Local NVMe" },
  { method: "getIdentity", engine: "Blood Node", cost: "Local NVMe", preset: "getIdentity" },
  { method: "getGenesisHash", engine: "Blood State · RAM", cost: "Local NVMe", preset: "getGenesisHash" },
  {
    method: "getMinimumBalanceForRentExemption",
    engine: "Blood State · in-process",
    cost: "Local NVMe",
    preset: "getMinimumBalanceForRentExemption",
  },
  { method: "getEpochSchedule", engine: "Blood State · Sysvar", cost: "Local NVMe", preset: "getEpochSchedule" },
  { method: "getTransactionCount", engine: "Blood State · NVMe", cost: "Local NVMe", preset: "getTransactionCount" },
  { method: "getSlotLeader", engine: "Blood State · Prophet", cost: "Local NVMe", preset: "getSlotLeader" },
  {
    method: "getSlotLeaders",
    engine: "Blood State · Prophet (1..5k)",
    cost: "Local NVMe",
    preset: "getSlotLeaders",
  },
  {
    method: "getLeaderSchedule",
    engine: "Blood State · EpochStakes",
    cost: "Local NVMe",
    preset: "getLeaderSchedule",
  },
  {
    method: "getVoteAccounts",
    engine: "Blood State · CF_EPOCH_STAKES",
    cost: "Local NVMe",
    preset: "getVoteAccounts",
  },
  { method: "getClusterNodes", engine: "Blood Node · CRDS roster", cost: "Local NVMe", preset: "getClusterNodes" },
  {
    method: "getRecentPerformanceSamples",
    engine: "Blood State · block window",
    cost: "Local NVMe",
    preset: "getRecentPerformanceSamples",
  },
  { method: "getInflationGovernor", engine: "Blood State · mainnet", cost: "Local NVMe" },
  { method: "getInflationRate", engine: "Blood State · epoch math", cost: "Local NVMe", preset: "getInflationRate" },
  { method: "getInflationReward", engine: "Blood State · fallback", cost: "Blood-first" },
  { method: "getSupply", engine: "Blood State · snapshot+NVMe", cost: "Blood-first", preset: "getSupply" },
  { method: "getLargestAccounts", engine: "Blood State · NVMe", cost: "Blood-first" },
  {
    method: "getStakeMinimumDelegation",
    engine: "Blood State · SIMD-0093",
    cost: "Local NVMe",
    preset: "getStakeMinimumDelegation",
  },
  { method: "getStakeActivation", engine: "Blood State · StakeHistory", cost: "Blood-first" },
  { method: "getLatestBlockhash", note: "finalized", engine: "Blood QUIC", cost: "Local NVMe", preset: "getLatestBlockhash" },
  { method: "isBlockhashValid", engine: "Blood QUIC", cost: "Local NVMe" },
  { method: "getFeeForMessage", engine: "Blood State · wire fee", cost: "Blood-first" },
  { method: "sendTransaction", engine: "Blood QUIC + Jito", cost: "Local NVMe", preset: "sendTransaction" },
  {
    method: "getSignatureStatuses",
    note: "Honest err",
    engine: "Blood SVM + NVMe + fallback",
    detail: "Never fabricates err: null for unexecuted txs; falls back for unexecuted status verification",
    cost: "Blood-first",
  },
  {
    method: "sendBundle",
    note: "Jito",
    engine: "Jito Block Engine · 1–5 txs",
    detail: "Atomic 1–5 tx bundle submission via Jito Block Engine + BAM DBI",
    cost: "Local NVMe",
  },
  {
    method: "simulateBundle",
    note: "Jito",
    engine: "Blood sBPF + NVMe · 1–5 txs",
    detail: "Sequential 1–5 tx bundle dry-run in local sBPF VM + NVMe state",
    cost: "Blood-first",
  },
  {
    method: "getBundleStatuses",
    note: "Jito",
    engine: "Jito + Blood NVMe",
    detail: "Landed bundle confirmation across Jito + Blood NVMe",
    cost: "Blood-first",
  },
  {
    method: "getInflightBundleStatuses",
    note: "Jito",
    engine: "Jito Block Engine · inflight",
    detail: "In-flight Jito bundle tracking",
    cost: "Local NVMe",
  },
  {
    method: "getTipAccounts",
    note: "Jito",
    engine: "Jito Mainnet · 8 tips",
    detail: "Official mainnet Jito tip accounts",
    cost: "Local NVMe",
    preset: "getTipAccounts",
  },
  {
    method: "getTipFloor",
    note: "BAM · 0-hop",
    engine: "TipFloorOracle · 30 slots",
    detail: "Zero-hop on-chain Jito/BAM tip percentiles + EMA (also GET /v1/tip-floor)",
    cost: "Local NVMe",
    preset: "getTipFloor",
  },
  {
    method: "getProgramAccounts",
    note: "Non-truncating",
    engine: "RocksDB CF_PROGRAM_ACCOUNTS",
    detail: "Secondary-indexed scan; returns -32005 -> getProgramAccountsV2 instead of truncating large sets",
    cost: "Local NVMe",
  },
  {
    method: "getProgramAccountsV2",
    note: "GPAv2",
    engine: "RocksDB CF_PROGRAM_ACCOUNTS",
    detail: "Cursor-paginated program scan (limit 1..10,000, paginationKey)",
    cost: "Local NVMe",
    preset: "getProgramAccountsV2",
  },
  {
    method: "getTokenLargestAccounts",
    note: "Top-20",
    engine: "RocksDB CF_MINT_HOLDERS",
    detail: "O(20) descending prefix seek without scanning",
    cost: "Local NVMe",
    preset: "getTokenLargestAccounts",
  },
  { method: "getRecentPrioritizationFees", engine: "Blood SVM", cost: "Local NVMe", preset: "getRecentPrioritizationFees" },
  { method: "getPriorityFeeEstimate", note: "Helius-compatible", engine: "Blood SVM", cost: "Local NVMe", preset: "getPriorityFeeEstimate" },
  { method: "getBlock", engine: "Blood State NVMe · full tx", cost: "Blood-first" },
  { method: "getBlockCommitment", engine: "Blood State · CF_BLOCKS", cost: "Local NVMe" },
  { method: "getBlockProduction", engine: "Blood State · Prophet+blocks", cost: "Local NVMe" },
  { method: "getBlockTime", engine: "Blood State · CF_BLOCKS", cost: "Local NVMe", preset: "getBlockTime" },
  { method: "getBlocks", engine: "Blood State · up to 500k slots", cost: "Local NVMe", preset: "getBlocks" },
  { method: "getBlocksWithLimit", engine: "Blood State · CF_BLOCKS", cost: "Local NVMe", preset: "getBlocksWithLimit" },
  {
    method: "getFirstAvailableBlock",
    engine: "Blood State · CF_BLOCKS",
    cost: "Local NVMe",
    preset: "getFirstAvailableBlock",
  },
  { method: "minimumLedgerSlot", engine: "Blood State · CF_BLOCKS", cost: "Local NVMe", preset: "minimumLedgerSlot" },
  {
    method: "getHighestSnapshotSlot",
    engine: "Blood State · snapshot",
    cost: "Local NVMe",
    preset: "getHighestSnapshotSlot",
  },
  { method: "getMaxRetransmitSlot", engine: "Blood Node · slot head", cost: "Local NVMe" },
  { method: "getMaxShredInsertSlot", engine: "Blood Node · shred head", cost: "Local NVMe" },
  { method: "getTransaction", engine: "Blood SVM + NVMe + fallback", cost: "Blood-first" },
  {
    method: "getBalance",
    note: "No stale auth",
    engine: "Blood SVM + NVMe + fallback",
    detail: "Falls back when local account is stale or unexecuted; never serves stale balance as authoritative",
    cost: "Blood-first",
    preset: "getBalance",
  },
  { method: "getAccountInfo", engine: "Blood SVM + NVMe + fallback", cost: "Blood-first" },
  { method: "getTokenAccountsByOwner", engine: "OwnerTokenIndex + fallback", cost: "Blood-first" },
  { method: "getAsset", note: "DAS", engine: "Blood SVM + fallback", cost: "Blood-first", preset: "getAsset" },
  { method: "getAssetsByOwner", note: "DAS", engine: "Blood SVM + fallback", cost: "Fallback" },
  { method: "blood_getFundingAncestry", engine: "Blood SVM", cost: "Local NVMe", preset: "blood_getFundingAncestry" },
];

const QUICKSTART_TABS: { key: SnippetKey; label: string }[] = [
  { key: "web3", label: "@solana/web3.js" },
  { key: "jito", label: "Jito Bundle" },
  { key: "curl", label: "curl" },
  { key: "ws", label: "WebSocket" },
  { key: "das", label: "DAS getAsset" },
];

const PRESET_LIST: { key: PresetKey; label: string; group: "core" | "standard" | "write" }[] = [
  { key: "getLatestBlockhash", label: "getLatestBlockhash", group: "core" },
  { key: "getPriorityFeeEstimate", label: "getPriorityFeeEstimate", group: "core" },
  { key: "getRecentPrioritizationFees", label: "getRecentPrioritizationFees", group: "core" },
  { key: "getTipAccounts", label: "getTipAccounts", group: "core" },
  { key: "getTipFloor", label: "getTipFloor (0-hop BAM)", group: "core" },
  { key: "getProgramAccountsV2", label: "getProgramAccountsV2 (GPAv2)", group: "core" },
  { key: "getTokenLargestAccounts", label: "getTokenLargestAccounts", group: "core" },
  { key: "getAsset", label: "getAsset (DAS)", group: "core" },
  { key: "getBalance", label: "getBalance", group: "core" },
  { key: "getSlot", label: "getSlot", group: "core" },
  { key: "getMinimumBalanceForRentExemption", label: "getMinimumBalanceForRentExemption", group: "standard" },
  { key: "getGenesisHash", label: "getGenesisHash", group: "standard" },
  { key: "getIdentity", label: "getIdentity", group: "standard" },
  { key: "getSlotLeader", label: "getSlotLeader", group: "standard" },
  { key: "getSlotLeaders", label: "getSlotLeaders", group: "standard" },
  { key: "getLeaderSchedule", label: "getLeaderSchedule", group: "standard" },
  { key: "getVoteAccounts", label: "getVoteAccounts", group: "standard" },
  { key: "getEpochSchedule", label: "getEpochSchedule", group: "standard" },
  { key: "getTransactionCount", label: "getTransactionCount", group: "standard" },
  { key: "getInflationRate", label: "getInflationRate", group: "standard" },
  { key: "getSupply", label: "getSupply", group: "standard" },
  { key: "getClusterNodes", label: "getClusterNodes", group: "standard" },
  { key: "getRecentPerformanceSamples", label: "getRecentPerformanceSamples", group: "standard" },
  { key: "getStakeMinimumDelegation", label: "getStakeMinimumDelegation", group: "standard" },
  { key: "getBlockTime", label: "getBlockTime", group: "standard" },
  { key: "getBlocks", label: "getBlocks", group: "standard" },
  { key: "getBlocksWithLimit", label: "getBlocksWithLimit", group: "standard" },
  { key: "getFirstAvailableBlock", label: "getFirstAvailableBlock", group: "standard" },
  { key: "minimumLedgerSlot", label: "minimumLedgerSlot", group: "standard" },
  { key: "getHighestSnapshotSlot", label: "getHighestSnapshotSlot", group: "standard" },
  { key: "blood_getFundingAncestry", label: "blood_getFundingAncestry", group: "write" },
  { key: "sendTransaction", label: "sendTransaction (info)", group: "write" },
];

const QUICK_PRESETS: readonly PresetKey[] = [
  "getPriorityFeeEstimate",
  "getTipFloor",
  "getLatestBlockhash",
  "getSlot",
  "getSlotLeader",
  "getProgramAccountsV2",
  "getTokenLargestAccounts",
  "getEpochSchedule",
  "getTransactionCount",
  "getAsset",
  "getBalance",
  "blood_getFundingAncestry",
];

const WIRE_PIPELINE_SPECS = [
  {
    label: "Yellowstone gRPC",
    value: "grpc.bloodclient.app:443",
    sub: "Native tonic h2c · Subscribe + GetSlot",
  },
  {
    label: "Secondary Indexes & BAM",
    value: "GPAv2 · Top-20 · TipFloor",
    sub: "Non-truncating -32005 · Jito BAM DBI",
  },
  {
    label: "P2P Verify, FEC & BSHM v3",
    value: "GF(2^8) RS · 4 Verify Tiles",
    sub: "0 external RPC in node/ · /dev/shm ring",
  },
  {
    label: "Conformance & Primitives",
    value: "Protosol 62/62 · BLS12-381",
    sub: "4/4 official .fix · RFC 9380 Votor verifier",
  },
] as const;

function compactCount(value: number): string {
  if (value >= 1_000_000_000) return `${(value / 1_000_000_000).toFixed(2)}B`;
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1_000) return `${Math.round(value / 1_000)}k`;
  return String(Math.round(value));
}

function logBarPct(value: number, peak: number): number {
  const safeVal = Math.max(value, 10);
  const safePeak = Math.max(peak, 1000);
  const ratio = Math.log10(safeVal) / Math.log10(safePeak);
  return Math.max(10, Math.min(100, ratio * 100));
}

function compactStreamSummary(event: StreamEvent): string {
  const s = event.summary;
  if (event.channel === "blocks") {
    return s.replace(/^Block\s+#[\d,]+\s*·\s*/i, "");
  }
  if (event.channel === "slot") {
    return s.replace(/^Slot\s+#[\d,]+\s*·\s*/i, "");
  }
  if (event.channel === "fundings") {
    return s
      .replace(/\s+funded\s+/i, " → ")
      .replace(/\.\.\./g, "…")
      .replace(/(\d+\.\d{2})\d+\s*SOL/i, "$1 SOL");
  }
  if (event.channel === "fees") {
    return s.replace(/^Priority fees\s*·\s*/i, "");
  }
  return s.replace(/\.\.\./g, "…");
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function num(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  return null;
}

function intOrNull(value: unknown): number | null {
  const n = num(value);
  return n !== null ? Math.floor(n) : null;
}

function strOrNull(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function formatMicroLamports(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "—";
  if (value === 0) return "0";
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`;
  return count(Math.round(value));
}

function microLamportsToSol200k(microLamportsPerCu: number): number {
  return (microLamportsPerCu * CU_SAMPLE) / 1e15;
}

function formatSolAmount(sol: number | null): string {
  if (sol === null || !Number.isFinite(sol)) return "—";
  if (sol <= 0) return "0 SOL";
  if (sol < 0.000001) return "<0.000001 SOL";
  if (sol < 0.001) return `${sol.toFixed(6)} SOL`;
  if (sol < 0.1) return `${sol.toFixed(5)} SOL`;
  return `${sol.toFixed(4)} SOL`;
}

function makeTier(microLamportsPerCu: number, solPer200kCu?: number | null): NormalizedTier {
  const clean = Math.max(0, Math.round(microLamportsPerCu));
  return {
    microLamportsPerCu: clean,
    solPer200kCu:
      solPer200kCu !== null && solPer200kCu !== undefined && Number.isFinite(solPer200kCu)
        ? solPer200kCu
        : microLamportsToSol200k(clean),
  };
}

function parseProphetPayload(raw: unknown): ProphetTelemetry | null {
  const obj = asRecord(raw);
  if (!obj) return null;
  const hasKnownKey =
    "epoch" in obj ||
    "turns" in obj ||
    "strict" in obj ||
    "hits" in obj ||
    "upcoming_warm" in obj;
  if (!hasKnownKey) return null;
  return {
    epoch: intOrNull(obj.epoch) ?? 0,
    turns: intOrNull(obj.turns) ?? 0,
    strict: obj.strict === true,
    updates: intOrNull(obj.updates) ?? 0,
    hits: intOrNull(obj.hits) ?? 0,
    misses: intOrNull(obj.misses) ?? 0,
    strict_rejects: intOrNull(obj.strict_rejects) ?? 0,
    fallback_hunts: intOrNull(obj.fallback_hunts) ?? 0,
    prewarmed: intOrNull(obj.prewarmed) ?? 0,
    prewarm_hits: intOrNull(obj.prewarm_hits) ?? 0,
    forward_fanouts: intOrNull(obj.forward_fanouts) ?? 0,
    upcoming_warm: intOrNull(obj.upcoming_warm) ?? 0,
    last_ms: intOrNull(obj.last_ms) ?? 0,
  };
}

function parseSchedulePayload(raw: unknown): ScheduleTelemetry | null {
  const obj = asRecord(raw);
  if (!obj) return null;
  const hasKnownKey =
    "ok" in obj ||
    "epoch" in obj ||
    "strict" in obj ||
    "activeValidators" in obj ||
    "nodeTurns" in obj;
  if (!hasKnownKey) return null;
  return {
    ok: obj.ok === true,
    epoch: intOrNull(obj.epoch) ?? 0,
    strict: obj.strict === true,
    accuracyBps: intOrNull(obj.accuracyBps),
    activeValidators: intOrNull(obj.activeValidators) ?? 0,
    nodeTurns: intOrNull(obj.nodeTurns) ?? 0,
    nodeHits: intOrNull(obj.nodeHits) ?? 0,
  };
}

function parseLivePayload(raw: unknown): LiveTelemetry | null {
  const obj = asRecord(raw);
  if (!obj) return null;
  const courierRaw = asRecord(obj.courier);
  const courier: CourierTale | null = courierRaw
    ? {
        called: intOrNull(courierRaw.called) ?? 0,
        opened: intOrNull(courierRaw.opened) ?? 0,
        strangers: intOrNull(courierRaw.strangers) ?? 0,
        silent: intOrNull(courierRaw.silent) ?? 0,
        taken: intOrNull(courierRaw.taken) ?? 0,
        read: intOrNull(courierRaw.read) ?? 0,
        over: intOrNull(courierRaw.over) ?? 0,
      }
    : null;
  return {
    slot: intOrNull(obj.slot) ?? 0,
    nodes: intOrNull(obj.nodes) ?? 0,
    passed: intOrNull(obj.passed) ?? 0,
    missed: intOrNull(obj.missed) ?? 0,
    rtt: num(obj.rtt) ?? 0,
    courier,
    prophet: parseProphetPayload(obj.prophet),
  };
}

/** Extracts a fee tier from either `{ microLamportsPerCu, solPer200kCu }` (Blood `/api/fees`) or a plain number. */
function pickFeeTier(
  sources: (Record<string, unknown> | null)[],
  keys: string[],
): NormalizedTier | null {
  for (const src of sources) {
    if (!src) continue;
    for (const key of keys) {
      const rawVal = src[key];
      const direct = num(rawVal);
      if (direct !== null) return makeTier(direct);
      const quote = asRecord(rawVal);
      if (quote) {
        const ul = num(quote.microLamportsPerCu ?? quote.microLamports ?? quote.fee ?? quote.p50);
        if (ul !== null) {
          const sol = num(quote.solPer200kCu);
          return makeTier(ul, sol);
        }
      }
    }
  }
  return null;
}

function parseFeeHistoryEntry(entry: unknown): FeeSlotPoint | null {
  if (Array.isArray(entry)) {
    const slot = intOrNull(entry[0]);
    if (slot === null || slot <= 0) return null;
    if (entry.length >= 6) {
      const p50 = num(entry[2]);
      if (p50 === null) return null;
      return {
        slot,
        p50,
        p90: num(entry[4]),
        paidTxs: intOrNull(entry[6] ?? entry[5]),
      };
    }
    const p50 = num(entry[1]);
    if (p50 === null) return null;
    return {
      slot,
      p50,
      p90: num(entry[2]),
      paidTxs: intOrNull(entry[3]),
    };
  }
  const obj = asRecord(entry);
  if (!obj) return null;
  const slot = intOrNull(obj.slot);
  const p50 = num(obj.p50 ?? obj.median ?? obj.prioritizationFee ?? obj.fee ?? obj.microLamports);
  if (slot === null || slot <= 0 || p50 === null) return null;
  const p90 = num(obj.p90 ?? obj.high ?? obj.turbo ?? obj.veryHigh ?? obj.max);
  const paidTxs = intOrNull(obj.paid ?? obj.paidTxs ?? obj.paid_txs ?? obj.txs ?? obj.txCount);
  return { slot, p50, p90, paidTxs };
}

function percentileFromSorted(sorted: number[], pct: number): number | null {
  if (sorted.length === 0) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * pct)));
  return sorted[idx];
}

function parseFeesPayload(raw: unknown): NormalizedFees | null {
  const obj = asRecord(raw);
  if (!obj) return null;

  const nestedSources = [
    asRecord(obj.tiers),
    asRecord(obj.levels),
    asRecord(obj.percentiles),
    asRecord(obj.priorityFeeLevels),
    asRecord(obj.fees),
    obj,
  ];

  const rawList =
    (Array.isArray(obj.recent) && obj.recent) ||
    (Array.isArray(obj.history) && obj.history) ||
    (Array.isArray(obj.slots) && obj.slots) ||
    (Array.isArray(obj.blocks) && obj.blocks) ||
    (Array.isArray(obj.samples) && obj.samples) ||
    [];

  const history = rawList
    .map(parseFeeHistoryEntry)
    .filter((item): item is FeeSlotPoint => item !== null)
    .sort((a, b) => a.slot - b.slot)
    .slice(-FEE_BAR_SLOTS);

  let p25 = pickFeeTier(nestedSources, ["economy", "p25", "low"]);
  let p50 = pickFeeTier(nestedSources, ["standard", "p50", "medium", "median"]);
  let p75 = pickFeeTier(nestedSources, ["fast", "p75", "high"]);
  let p90 = pickFeeTier(nestedSources, ["turbo", "p90", "veryHigh"]);
  let p99 = pickFeeTier(nestedSources, ["ultra", "p99", "unsafeMax", "max"]);

  if (!p50 && history.length > 0) {
    const sorted = history.map((h) => h.p50).sort((a, b) => a - b);
    const v25 = percentileFromSorted(sorted, 0.25);
    const v50 = percentileFromSorted(sorted, 0.5);
    const v75 = percentileFromSorted(sorted, 0.75);
    const v90 = percentileFromSorted(sorted, 0.9);
    const v99 = percentileFromSorted(sorted, 0.99);
    p25 = p25 ?? (v25 !== null ? makeTier(v25) : null);
    p50 = v50 !== null ? makeTier(v50) : null;
    p75 = p75 ?? (v75 !== null ? makeTier(v75) : null);
    p90 = p90 ?? (v90 !== null ? makeTier(v90) : null);
    p99 = p99 ?? (v99 !== null ? makeTier(v99) : null);
  }

  const slot =
    intOrNull(obj.slot ?? obj.headSlot ?? obj.latestSlot) ??
    (history.length > 0 ? history[history.length - 1].slot : null);
  const samples = intOrNull(obj.samples);
  const accounts = intOrNull(obj.accounts ?? obj.ramAccounts ?? obj.svmAccounts);
  const source = strOrNull(obj.source);

  if (!p50 && history.length === 0 && slot === null) return null;
  return { slot, samples, p25, p50, p75, p90, p99, history, accounts, source };
}

function buildPresetPayload(
  key: PresetKey,
  ctx: { mint: string; wallet: string; fundedWallet: string; slot?: number },
): string {
  const recentSlot = ctx.slot && ctx.slot > 2 ? ctx.slot - 2 : 350_000_000;
  const payload = (() => {
    switch (key) {
      case "getLatestBlockhash":
        return {
          jsonrpc: "2.0",
          id: 1,
          method: "getLatestBlockhash",
          params: [{ commitment: "confirmed" }],
        };
      case "getPriorityFeeEstimate":
        return {
          jsonrpc: "2.0",
          id: 1,
          method: "getPriorityFeeEstimate",
          params: [{ options: { includeAllPriorityFeeLevels: true } }],
        };
      case "getRecentPrioritizationFees":
        return {
          jsonrpc: "2.0",
          id: 1,
          method: "getRecentPrioritizationFees",
          params: [],
        };
      case "getTipAccounts":
        return {
          jsonrpc: "2.0",
          id: 1,
          method: "getTipAccounts",
          params: [],
        };
      case "getTipFloor":
        return {
          jsonrpc: "2.0",
          id: 1,
          method: "getTipFloor",
          params: [],
        };
      case "getProgramAccountsV2":
        return {
          jsonrpc: "2.0",
          id: 1,
          method: "getProgramAccountsV2",
          params: [
            "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
            { limit: 3, encoding: "base64" },
          ],
        };
      case "getTokenLargestAccounts":
        return {
          jsonrpc: "2.0",
          id: 1,
          method: "getTokenLargestAccounts",
          params: ["EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"],
        };
      case "getAsset":
        return {
          jsonrpc: "2.0",
          id: 1,
          method: "getAsset",
          params: { id: ctx.mint },
        };
      case "getBalance":
        return {
          jsonrpc: "2.0",
          id: 1,
          method: "getBalance",
          params: [ctx.wallet, { commitment: "confirmed" }],
        };
      case "getSlot":
        return {
          jsonrpc: "2.0",
          id: 1,
          method: "getSlot",
          params: [{ commitment: "confirmed" }],
        };
      case "getMinimumBalanceForRentExemption":
        return {
          jsonrpc: "2.0",
          id: 1,
          method: "getMinimumBalanceForRentExemption",
          params: [165],
        };
      case "getGenesisHash":
        return {
          jsonrpc: "2.0",
          id: 1,
          method: "getGenesisHash",
          params: [],
        };
      case "getSlotLeader":
        return {
          jsonrpc: "2.0",
          id: 1,
          method: "getSlotLeader",
          params: [],
        };
      case "getSlotLeaders":
        return {
          jsonrpc: "2.0",
          id: 1,
          method: "getSlotLeaders",
          params: [ctx.slot && ctx.slot > 0 ? ctx.slot : 350_000_000, 4],
        };
      case "getLeaderSchedule":
        return {
          jsonrpc: "2.0",
          id: 1,
          method: "getLeaderSchedule",
          params: [null],
        };
      case "getVoteAccounts":
        return {
          jsonrpc: "2.0",
          id: 1,
          method: "getVoteAccounts",
          params: [],
        };
      case "getBlockTime":
        return {
          jsonrpc: "2.0",
          id: 1,
          method: "getBlockTime",
          params: [recentSlot],
        };
      case "getBlocks":
        return {
          jsonrpc: "2.0",
          id: 1,
          method: "getBlocks",
          params: [Math.max(0, recentSlot - 10), recentSlot],
        };
      case "getBlocksWithLimit":
        return {
          jsonrpc: "2.0",
          id: 1,
          method: "getBlocksWithLimit",
          params: [Math.max(0, recentSlot - 10), 5],
        };
      case "getFirstAvailableBlock":
        return {
          jsonrpc: "2.0",
          id: 1,
          method: "getFirstAvailableBlock",
          params: [],
        };
      case "minimumLedgerSlot":
        return {
          jsonrpc: "2.0",
          id: 1,
          method: "minimumLedgerSlot",
          params: [],
        };
      case "getHighestSnapshotSlot":
        return {
          jsonrpc: "2.0",
          id: 1,
          method: "getHighestSnapshotSlot",
          params: [],
        };
      case "getTransactionCount":
        return {
          jsonrpc: "2.0",
          id: 1,
          method: "getTransactionCount",
          params: [{ commitment: "confirmed" }],
        };
      case "getEpochSchedule":
        return {
          jsonrpc: "2.0",
          id: 1,
          method: "getEpochSchedule",
          params: [],
        };
      case "getInflationRate":
        return {
          jsonrpc: "2.0",
          id: 1,
          method: "getInflationRate",
          params: [],
        };
      case "getSupply":
        return {
          jsonrpc: "2.0",
          id: 1,
          method: "getSupply",
          params: [{ excludeNonCirculatingAccountsList: true }],
        };
      case "getClusterNodes":
        return {
          jsonrpc: "2.0",
          id: 1,
          method: "getClusterNodes",
          params: [],
        };
      case "getRecentPerformanceSamples":
        return {
          jsonrpc: "2.0",
          id: 1,
          method: "getRecentPerformanceSamples",
          params: [4],
        };
      case "getStakeMinimumDelegation":
        return {
          jsonrpc: "2.0",
          id: 1,
          method: "getStakeMinimumDelegation",
          params: [],
        };
      case "getIdentity":
        return {
          jsonrpc: "2.0",
          id: 1,
          method: "getIdentity",
          params: [],
        };
      case "blood_getFundingAncestry":
        return {
          jsonrpc: "2.0",
          id: 1,
          method: "blood_getFundingAncestry",
          params: [ctx.fundedWallet],
        };
      case "sendTransaction":
        return {
          jsonrpc: "2.0",
          id: 1,
          method: "sendTransaction",
          params: [
            "<BASE64_SIGNED_TRANSACTION_BYTES>",
            {
              encoding: "base64",
              skipPreflight: true,
              maxRetries: 0,
            },
          ],
        };
    }
  })();

  return JSON.stringify(payload, null, 2);
}

/** Lightweight, injection-safe JSON token highlighter rendered as React spans. */
function JsonSyntaxView({ text }: { text: string }) {
  const tokens = useMemo(() => {
    const out: { value: string; cls: string }[] = [];
    const regex =
      /("(?:\\u[a-fA-F0-9]{4}|\\[^u]|[^\\"])*"(?:\s*:)?|\b(?:true|false|null)\b|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/g;
    let last = 0;
    let match: RegExpExecArray | null;
    while ((match = regex.exec(text)) !== null) {
      if (match.index > last) {
        out.push({ value: text.slice(last, match.index), cls: "text-white/45" });
      }
      const token = match[0];
      let cls = "text-bone";
      if (token.startsWith('"')) {
        cls = token.endsWith(":") ? "text-[#ff9b93]" : "text-[#ffd8b8]";
      } else if (token === "true" || token === "false" || token === "null") {
        cls = "text-[#60a5fa]";
      }
      out.push({ value: token, cls });
      last = regex.lastIndex;
    }
    if (last < text.length) {
      out.push({ value: text.slice(last), cls: "text-white/45" });
    }
    return out;
  }, [text]);

  return (
    <>
      {tokens.map((tok, i) => (
        <span key={i} className={tok.cls}>
          {tok.value}
        </span>
      ))}
    </>
  );
}

/**
 * Subscribes to `BloodSocket` `bloodStateSubscribe` pushes for 0.00 ms telemetry updates,
 * falling back to direct `GET https://rpc.bloodclient.app/v1/live` + `/v1/fees` + `/v1/schedule`
 * (and gracefully to `/api/*` only if direct fails) when WS has not yet pushed fresh state.
 */
function useRpcTelemetry(intervalMs = FALLBACK_POLL_MS) {
  const [state, setState] = useState<{
    fees: NormalizedFees | null;
    live: LiveTelemetry | null;
    overview: ExplorerOverviewData | null;
    schedule: ScheduleTelemetry | null;
    ramAccounts: number | null;
    wsSlot: number | null;
    offline: boolean;
  }>({
    fees: null,
    live: null,
    overview: null,
    schedule: null,
    ramAccounts: null,
    wsSlot: null,
    offline: false,
  });

  useEffect(() => {
    let stopped = false;
    let inFlight = false;
    let lastScheduleAt = 0;
    let lastOverviewAt = 0;
    let lastWsFeesAt = 0;
    let lastWsLiveAt = 0;
    let lastWsScheduleAt = 0;
    let hasFeeHistory = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const mergeFees = (
      incoming: NormalizedFees | null,
      prev: NormalizedFees | null,
    ): NormalizedFees | null => {
      if (!incoming) return prev;
      if (incoming.history.length > 0) {
        hasFeeHistory = true;
        return incoming;
      }
      if (prev && prev.history.length > 0) {
        hasFeeHistory = true;
        return { ...incoming, history: prev.history };
      }
      return incoming;
    };

    const applySocketSnapshot = (snap: BloodStateSnapshot) => {
      if (stopped) return;
      const now = Date.now();
      const pushedFees = snap.fees ? parseFeesPayload(snap.fees) : null;
      const pushedLive = snap.live ? parseLivePayload(snap.live) : null;
      const pushedSchedule = snap.schedule ? parseSchedulePayload(snap.schedule) : null;
      if (pushedFees) {
        lastWsFeesAt = snap.feesUpdatedAt ?? snap.updatedAt ?? now;
        if (pushedFees.history.length > 0) hasFeeHistory = true;
      }
      if (pushedLive) lastWsLiveAt = snap.liveUpdatedAt ?? snap.updatedAt ?? now;
      if (pushedSchedule) lastWsScheduleAt = snap.updatedAt ?? now;

      if (!pushedFees && !pushedLive && !pushedSchedule && snap.slot === null) return;
      setState((prev) => ({
        fees: mergeFees(pushedFees, prev.fees),
        live: pushedLive ?? prev.live,
        overview: prev.overview,
        schedule: pushedSchedule ?? prev.schedule,
        ramAccounts: pushedFees?.accounts ?? prev.ramAccounts,
        wsSlot:
          snap.slot !== null && (prev.wsSlot === null || snap.slot > prev.wsSlot)
            ? snap.slot
            : prev.wsSlot,
        offline: false,
      }));
    };

    const unsubSocket = subscribeBloodState(applySocketSnapshot);
    applySocketSnapshot(getBloodStateSnapshot());

    const schedulePoll = () => {
      clearTimeout(timer);
      if (!stopped && !document.hidden) timer = setTimeout(poll, intervalMs);
    };

    const fetchJson = async (url: string, init?: RequestInit): Promise<unknown | null> => {
      try {
        const res = await fetch(url, {
          cache: "no-store",
          ...init,
          signal: init?.signal ?? AbortSignal.timeout(4_000),
        });
        if (!res.ok) return null;
        return await res.json();
      } catch {
        return null;
      }
    };

    const fetchDirectOrFallback = async (
      directPath: string,
      fallbackPath: string,
      timeoutMs = 3_500,
    ): Promise<unknown | null> => {
      const direct = await fetchJson(`${DIRECT_API_BASE}${directPath}`, {
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (direct !== null) return direct;
      return fetchJson(fallbackPath, {
        signal: AbortSignal.timeout(timeoutMs),
      });
    };

    const poll = async () => {
      if (stopped || inFlight || document.hidden) return;
      inFlight = true;
      try {
        const now = Date.now();
        const wsOpen = isBloodSocketOpen();
        const needFees =
          !hasFeeHistory || !(wsOpen && lastWsFeesAt > 0 && now - lastWsFeesAt < WS_PUSH_FRESH_MS);
        const needLive = !(wsOpen && lastWsLiveAt > 0 && now - lastWsLiveAt < WS_PUSH_FRESH_MS);
        const needSchedule =
          !(wsOpen && lastWsScheduleAt > 0 && now - lastWsScheduleAt < SCHEDULE_POLL_MS) &&
          (lastScheduleAt === 0 || now - lastScheduleAt >= SCHEDULE_POLL_MS);
        const needOverview =
          lastOverviewAt === 0 || now - lastOverviewAt >= OVERVIEW_POLL_MS;

        if (!needFees && !needLive && !needSchedule && !needOverview) {
          return;
        }

        if (needSchedule) lastScheduleAt = now;
        if (needOverview) lastOverviewAt = now;

        const [feesRaw, liveRaw, overviewRaw, scheduleRaw] = await Promise.all([
          needFees ? fetchDirectOrFallback("/v1/fees", "/api/fees") : Promise.resolve(null),
          needLive ? fetchDirectOrFallback("/v1/live", "/api/live") : Promise.resolve(null),
          needOverview ? fetchJson("/api/explorer/overview") : Promise.resolve(null),
          needSchedule
            ? fetchDirectOrFallback("/v1/schedule", "/api/schedule", 4_000)
            : Promise.resolve(null),
        ]);

        let fees = needFees ? parseFeesPayload(feesRaw) : null;
        if (needFees && !fees) {
          const rpcFallback = await fetchJson("/api/rpc", {
            method: "POST",
            headers: { "content-type": "text/plain" },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "getRecentPrioritizationFees",
              params: [],
            }),
          });
          const rpcObj = asRecord(rpcFallback);
          if (rpcObj && Array.isArray(rpcObj.result) && rpcObj.result.length > 0) {
            fees = parseFeesPayload({ recent: rpcObj.result, source: "blood-svm" });
          }
        }

        const live = needLive ? parseLivePayload(liveRaw) : null;
        const scheduleData = scheduleRaw !== null ? parseSchedulePayload(scheduleRaw) : null;
        const overview =
          overviewRaw && typeof overviewRaw === "object" && !Array.isArray(overviewRaw)
            ? (overviewRaw as ExplorerOverviewData)
            : null;
        const overviewRec = asRecord(overviewRaw);
        const ramAccounts =
          fees?.accounts ??
          intOrNull(overviewRec?.svmAccounts ?? overviewRec?.accounts ?? overviewRec?.ramAccounts) ??
          null;

        if (!stopped) {
          const anyOk = Boolean(fees || live || overview || wsOpen);
          setState((prev) => ({
            fees: mergeFees(fees, prev.fees),
            live: live ?? prev.live,
            overview: overview ?? prev.overview,
            schedule: scheduleData ?? prev.schedule,
            ramAccounts: ramAccounts ?? prev.ramAccounts,
            wsSlot: prev.wsSlot,
            offline: !anyOk && !prev.live && !prev.fees,
          }));
        }
      } finally {
        inFlight = false;
        schedulePoll();
      }
    };

    const onVisibility = () => {
      clearTimeout(timer);
      if (!document.hidden) void poll();
    };

    document.addEventListener("visibilitychange", onVisibility);
    if (!document.hidden) void poll();

    return () => {
      stopped = true;
      clearTimeout(timer);
      unsubSocket();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [intervalMs]);

  return state;
}

/** Interactive Blood RPC & Live Infrastructure Workbench (`/rpc`). */
export function RpcWorkbench() {
  const { fees, live, overview, schedule, ramAccounts, wsSlot, offline } =
    useRpcTelemetry(FALLBACK_POLL_MS);

  // Live mainnet addresses and slot sourced from Blood Explorer overview + WS/live with `$BLOOD` fallbacks.
  const liveContext = useMemo(() => {
    const topMint = overview?.txs?.find((tx) => tx.mint)?.mint ?? DEFAULT_BLOOD_MINT;
    const topWallet =
      overview?.txs?.find((tx) => tx.signer)?.signer ??
      overview?.fundings?.[0]?.wallet ??
      DEFAULT_BLOOD_WALLET;
    const fundedWallet = overview?.fundings?.[0]?.wallet ?? topWallet;
    const slot = Math.max(live?.slot ?? 0, overview?.slot ?? 0, fees?.slot ?? 0, wsSlot ?? 0);
    return { mint: topMint, wallet: topWallet, fundedWallet, slot };
  }, [fees?.slot, live?.slot, overview, wsSlot]);

  // Priority fee chart hover/focus state.
  const [hoveredBarIdx, setHoveredBarIdx] = useState<number | null>(null);

  // JSON-RPC Playground state.
  const [activePreset, setActivePreset] = useState<PresetKey>("getPriorityFeeEstimate");
  const [requestText, setRequestText] = useState<string>(() =>
    buildPresetPayload("getPriorityFeeEstimate", {
      mint: DEFAULT_BLOOD_MINT,
      wallet: DEFAULT_BLOOD_WALLET,
      fundedWallet: DEFAULT_BLOOD_WALLET,
    }),
  );
  const [sending, setSending] = useState(false);
  const [copiedCurl, setCopiedCurl] = useState(false);
  const [response, setResponse] = useState<RpcResponseState>({
    status: null,
    statusText: "",
    latencyMs: null,
    serverLatencyMs: null,
    source: null,
    rpcCalls: null,
    body: "",
    error: null,
  });
  const playgroundRef = useRef<HTMLDivElement>(null);
  const autoRanRef = useRef(false);

  // Live Push Stream defaults to native WS (`wss://rpc.bloodclient.app/ws`) and falls back gracefully to SSE (`/api/stream`).
  const [transport, setTransport] = useState<StreamMode>("ws");
  const [paused, setPaused] = useState(false);
  const handleWsFallback = useCallback(() => {
    setTransport((prev) => (prev === "ws" ? "sse" : prev));
  }, []);
  const stream = useBloodStream({
    mode: transport,
    paused,
    maxEvents: MAX_STREAM_ROWS,
    wsUrl: WS_ENDPOINT,
    onWsFallback: handleWsFallback,
  });

  // Smooth 1s age ticker for the live push stream.
  const [clockMs, setClockMs] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => {
      if (!document.hidden) setClockMs(Date.now());
    }, 1000);
    return () => clearInterval(id);
  }, []);

  // Quickstart code snippet tab state + mobile expand toggles.
  const [snippetTab, setSnippetTab] = useState<SnippetKey>("web3");
  const [showAllMatrix, setShowAllMatrix] = useState(false);
  const [showAllMobileStream, setShowAllMobileStream] = useState(false);

  const sendRpcRequest = useCallback(async (rawBody: string) => {
    const trimmed = rawBody.trim();
    if (!trimmed) {
      setResponse({
        status: null,
        statusText: "Invalid JSON",
        latencyMs: null,
        serverLatencyMs: null,
        source: null,
        rpcCalls: null,
        body: "",
        error: "Enter a JSON-RPC 2.0 request object before sending.",
      });
      return;
    }

    try {
      JSON.parse(trimmed);
    } catch (err) {
      setResponse({
        status: null,
        statusText: "JSON syntax error",
        latencyMs: null,
        serverLatencyMs: null,
        source: null,
        rpcCalls: null,
        body: "",
        error: err instanceof Error ? err.message : "Invalid JSON payload.",
      });
      return;
    }

    const postJsonRpc = async (url: string) => {
      const started = performance.now();
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: trimmed,
        cache: "no-store",
        signal: AbortSignal.timeout(12_000),
      });
      const elapsed = Math.max(1, Math.round(performance.now() - started));
      const rawText = await res.text();
      return { res, elapsed, rawText };
    };

    setSending(true);
    const outerStart = performance.now();
    try {
      let outcome: { res: Response; elapsed: number; rawText: string };
      try {
        outcome = await postJsonRpc(RPC_ENDPOINT);
      } catch (directErr) {
        if (RPC_ENDPOINT === FALLBACK_RPC_ENDPOINT) throw directErr;
        outcome = await postJsonRpc(FALLBACK_RPC_ENDPOINT);
      }

      const { res, elapsed, rawText } = outcome;
      let formatted = rawText;
      try {
        formatted = JSON.stringify(JSON.parse(rawText), null, 2);
      } catch {
        // Preserve raw body if upstream returned non-JSON text.
      }
      setResponse({
        status: res.status,
        statusText: res.statusText || (res.ok ? "OK" : "Error"),
        latencyMs: elapsed,
        serverLatencyMs: res.headers.get("x-blood-latency-ms"),
        source: res.headers.get("x-blood-source"),
        rpcCalls: res.headers.get("x-blood-rpc-calls"),
        body: formatted,
        error: null,
      });
    } catch (err) {
      const elapsed = Math.max(1, Math.round(performance.now() - outerStart));
      setResponse({
        status: null,
        statusText: "Network error",
        latencyMs: elapsed,
        serverLatencyMs: null,
        source: null,
        rpcCalls: null,
        body: "",
        error: err instanceof Error ? err.message : `Failed to reach ${RPC_ENDPOINT}.`,
      });
    } finally {
      setSending(false);
    }
  }, []);

  // Auto-run `getPriorityFeeEstimate` once on mount so visitors see live 0-RPC JSON output immediately.
  useEffect(() => {
    if (autoRanRef.current) return;
    autoRanRef.current = true;
    const initial = buildPresetPayload("getPriorityFeeEstimate", {
      mint: DEFAULT_BLOOD_MINT,
      wallet: DEFAULT_BLOOD_WALLET,
      fundedWallet: DEFAULT_BLOOD_WALLET,
    });
    void sendRpcRequest(initial);
  }, [sendRpcRequest]);

  const handleSelectPreset = (key: PresetKey, autoSend = false) => {
    const nextPayload = buildPresetPayload(key, liveContext);
    setActivePreset(key);
    setRequestText(nextPayload);
    if (autoSend) void sendRpcRequest(nextPayload);
  };

  const handleFormatJson = () => {
    try {
      const parsed = JSON.parse(requestText);
      setRequestText(JSON.stringify(parsed, null, 2));
    } catch {
      // Leave user text untouched on syntax error.
    }
  };

  const handleCopyCurl = async () => {
    const compact = (() => {
      try {
        return JSON.stringify(JSON.parse(requestText));
      } catch {
        return requestText.replace(/\s+/g, " ").trim();
      }
    })();
    const cmd = `curl -sS -X POST ${RPC_ENDPOINT} \\\n  -H "Content-Type: application/json" \\\n  -d '${compact.replace(/'/g, "'\\''")}'`;
    if (await toClipboard(cmd)) {
      setCopiedCurl(true);
      setTimeout(() => setCopiedCurl(false), 1600);
    }
  };

  const handleMatrixTry = (preset: PresetKey) => {
    handleSelectPreset(preset, preset !== "sendTransaction");
    playgroundRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
  };

  // Merge SSE live fee updates when REST `/api/fees` is still warming.
  const effectiveTiers = useMemo(() => {
    const liveStreamFees = stream.lastFees;
    return [
      {
        name: "Economy",
        pct: "p25",
        tier: fees?.p25 ?? (liveStreamFees ? makeTier(liveStreamFees.economy) : null),
        tone: "text-white/85",
        highlight: false,
      },
      {
        name: "Standard",
        pct: "p50",
        tier: fees?.p50 ?? (liveStreamFees ? makeTier(liveStreamFees.standard) : null),
        tone: "text-bone",
        highlight: true,
      },
      {
        name: "Fast",
        pct: "p75",
        tier: fees?.p75 ?? (liveStreamFees ? makeTier(liveStreamFees.fast) : null),
        tone: "text-bone",
        highlight: false,
      },
      {
        name: "Turbo",
        pct: "p90",
        tier: fees?.p90 ?? (liveStreamFees ? makeTier(liveStreamFees.turbo) : null),
        tone: "text-[#fbbf24]",
        highlight: false,
      },
      {
        name: "Ultra",
        pct: "p99",
        tier: fees?.p99 ?? (liveStreamFees ? makeTier(liveStreamFees.ultra) : null),
        tone: "text-accent",
        highlight: false,
      },
    ];
  }, [fees, stream.lastFees]);

  const standardTier = effectiveTiers[1].tier;

  // Top 4-column open hairline telemetry strip (no redundant Standard Fee, honest QUIC state).
  const kpiItems = useMemo(() => {
    const headSlot = Math.max(
      live?.slot ?? 0,
      overview?.slot ?? 0,
      fees?.slot ?? 0,
      stream.lastSlot,
      wsSlot ?? 0,
    );
    const courier = live?.courier ?? null;
    const prophet = live?.prophet ?? null;
    const coins = overview?.svmCoins ?? null;
    const funders = overview?.svmFunders ?? null;
    const quicActive = courier !== null && courier.taken > 0;
    const prophetEpoch = prophet && prophet.epoch > 0 ? prophet.epoch : (schedule?.epoch ?? 0);
    const quicSub =
      prophet && prophet.turns > 0
        ? prophet.strict || schedule?.strict
          ? `Prophet 0.00ms · ${prophet.upcoming_warm}/4 warm · 100% strict`
          : `Prophet 0.00ms · ${prophet.upcoming_warm}/4 warm · Epoch ${count(prophetEpoch)}`
        : schedule?.ok && schedule.activeValidators > 0
          ? `${schedule.strict ? "Prophet strict" : "Prophet audit"} · Epoch ${count(schedule.epoch)} · ${count(schedule.activeValidators)} vals`
          : quicActive
            ? `${count(courier.opened)} leader lines`
            : "Direct TPU · 6-leader fan-out";

    return [
      {
        label: "Verified Head",
        value: headSlot > 0 ? count(headSlot) : "…",
        sub: live?.nodes ? `P2P node/ · 0 external RPC · ${count(live.nodes)} peers` : "P2P node/ · 0 external RPC",
        tone: "text-bone",
      },
      {
        label: "QUIC Write Path",
        value: quicActive ? `${count(courier.read)} / ${count(courier.taken)}` : "Armed",
        sub: quicSub,
        tone: quicActive ? "text-bone" : "text-up",
      },
      {
        label: "SVM Local State",
        value:
          ramAccounts !== null
            ? `${compactCount(ramAccounts)} accts`
            : coins !== null
              ? `${count(coins)} coins`
              : "1.25B NVMe",
        sub:
          ramAccounts !== null
            ? coins !== null
              ? `${count(coins)} coins · ${funders !== null ? `${compactCount(funders)} funders` : "0.01ms hot cache"}`
              : "Snapshot NVMe · fallback for unexecuted"
            : coins !== null
              ? funders !== null
                ? `1.25B NVMe snapshot · ${compactCount(funders)} funders`
                : `1.25B NVMe snapshot · ${compactCount(overview?.svmTrades ?? 0)} trades`
              : "Snapshot NVMe · fallback for unexecuted",
        tone: "text-bone",
      },
      {
        label: "Method Coverage",
        value: "70+ RPC · 7 WS · gRPC",
        sub: "Standard Solana · Jito/BAM · blood_*",
        tone: "text-accent",
      },
    ];
  }, [fees, live, overview, ramAccounts, schedule, stream.lastSlot, wsSlot]);

  // 30-slot chart bounds & active slot bar readout.
  const feeHistory = fees?.history ?? [];
  const chartMax = useMemo(() => {
    let peak = 1000;
    for (const point of feeHistory) {
      if (point.p50 > peak) peak = point.p50;
      if (point.p90 !== null && point.p90 > peak) peak = point.p90;
    }
    return peak;
  }, [feeHistory]);

  const activeFeeBar =
    feeHistory.length > 0
      ? feeHistory[hoveredBarIdx !== null && hoveredBarIdx < feeHistory.length ? hoveredBarIdx : feeHistory.length - 1]
      : null;

  // Quickstart code snippets formatted cleanly (<= 54 chars/line) so desktop never clips and mobile stays tidy.
  const snippets: Record<SnippetKey, string> = useMemo(
    () => ({
      web3: `import { Connection, PublicKey } from "@solana/web3.js";

const connection = new Connection(
  "${RPC_ENDPOINT}",
  {
    commitment: "confirmed",
    wsEndpoint: "${WS_ENDPOINT}",
  }
);

const [bh, slot] = await Promise.all([
  connection.getLatestBlockhash("confirmed"),
  connection.getSlot("confirmed"),
]);

const bal = await connection.getBalance(
  new PublicKey(
    "${liveContext.wallet}"
  )
);
console.log({ slot, bh: bh.blockhash, bal });`,

      jito: `// 1. Dry-run 1-5 txs sequentially in local sBPF
const RPC = "${RPC_ENDPOINT}";
const txs = [signedTxBase64, signedTipTxBase64];

const { result: sim } = await fetch(RPC, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "simulateBundle",
    params: [{ encodedTransactions: txs }],
  }),
}).then((r) => r.json());

if (sim?.value?.summary !== "succeeded") {
  throw new Error("Bundle dry-run failed");
}

// 2. Submit atomically via Jito Block Engine
const { result: bundleId } = await fetch(RPC, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({
    jsonrpc: "2.0",
    id: 2,
    method: "sendBundle",
    params: [txs, { encoding: "base64" }],
  }),
}).then((r) => r.json());

console.log({
  cu: sim.value.totalUnitsConsumed,
  bundleId,
});`,

      curl: `# Local Blood SVM priority fee estimate (X-Blood-Source: blood-svm)
curl -sS -X POST ${RPC_ENDPOINT} \\
  -H "Content-Type: application/json" \\
  -d '{
    "jsonrpc": "2.0",
    "id": 1,
    "method": "getPriorityFeeEstimate",
    "params": [{
      "options": { "includeAllPriorityFeeLevels": true }
    }]
  }' | jq .`,

      ws: `const PUMP =
  "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P";
const ws = new WebSocket(
  "${WS_ENDPOINT}"
);
const sub = (id, method, params) =>
  ws.send(JSON.stringify({
    jsonrpc: "2.0", id, method, params,
  }));

ws.onopen = () => {
  // 1. Pump.fun logs via mentions filter
  sub(1, "logsSubscribe", [
    { mentions: [PUMP] },
    { commitment: "confirmed" },
  ]);
  // 2. Real-time account state updates
  sub(2, "accountSubscribe", [
    "${liveContext.wallet}",
    { encoding: "base64" },
  ]);
  // 3. Program stream (dataSize + memcmp)
  sub(3, "programSubscribe", [PUMP, {
    encoding: "base64",
    filters: [
      { dataSize: 150 },
      { memcmp: { offset: 0, bytes: "4y6pru6YvC7" } },
    ],
  }]);
};

ws.onmessage = (e) => {
  const { method, params } = JSON.parse(e.data);
  if (method) console.log(method, params?.result);
};`,

      das: `const res = await fetch("${RPC_ENDPOINT}", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({
    jsonrpc: "2.0",
    id: "blood-das-1",
    method: "getAsset",
    params: {
      id: "${liveContext.mint}"
    },
  }),
});

console.log(res.headers.get("x-blood-source"));
console.log(res.headers.get("x-blood-rpc-calls"));
console.log(await res.json());`,
    }),
    [liveContext],
  );

  const streamStatusLabel =
    stream.status === "live"
      ? "Live"
      : stream.status === "paused"
        ? "Paused"
        : stream.status === "reconnecting"
          ? "Reconnecting…"
          : stream.status === "error"
            ? "Offline"
            : "Connecting…";

  const streamStatusTone =
    stream.status === "live"
      ? "text-up"
      : stream.status === "paused"
        ? "text-[#fbbf24]"
        : stream.status === "reconnecting" || stream.status === "error"
          ? "text-down"
          : "text-white/60";

  return (
    <div className="min-w-0 space-y-5">
      {/* 1. 2-Column Endpoint Strip */}
      <section
        aria-label="Blood RPC endpoints"
        className="grid grid-cols-1 gap-px overflow-hidden rounded-[12px] border border-white/10 bg-white/10 md:grid-cols-2"
      >
        <div className="flex min-w-0 flex-col justify-between gap-2 bg-panel px-4 py-3.5">
          <div className="flex min-w-0 items-center justify-between gap-2 text-[12px]">
            <span className="shrink-0 font-medium text-white/65">JSON-RPC 2.0</span>
            <span className="truncate font-mono text-[12px] text-up">Blood-first NVMe · QUIC · Jito · 70+ methods</span>
          </div>
          <div className="flex min-w-0 items-center justify-between gap-2.5">
            <code className="min-w-0 flex-1 overflow-x-auto whitespace-nowrap font-mono text-[12px] font-semibold text-bone [scrollbar-width:none] sm:truncate sm:text-[14px]">
              {RPC_ENDPOINT}
            </code>
            <CopyHashButton value={RPC_ENDPOINT} label="Copy" compactMobile className="shrink-0" />
          </div>
        </div>

        <div className="flex min-w-0 flex-col justify-between gap-2 bg-panel px-4 py-3.5">
          <div className="flex items-center justify-between gap-2 text-[12px]">
            <span className="font-medium text-white/65">Native WebSocket · 7 streams</span>
            <a
              href={SSE_PATH}
              target="_blank"
              rel="noreferrer"
              className="inline-flex shrink-0 items-center gap-1 font-mono text-[12px] text-accent transition-colors hover:text-white"
            >
              <span>SSE {SSE_PATH}</span>
              <ArrowUpRight size={12} weight="bold" aria-hidden />
            </a>
          </div>
          <div className="flex min-w-0 items-center justify-between gap-2.5">
            <code className="min-w-0 flex-1 overflow-x-auto whitespace-nowrap font-mono text-[12px] font-semibold text-bone [scrollbar-width:none] sm:truncate sm:text-[14px]">
              {WS_ENDPOINT}
            </code>
            <CopyHashButton value={WS_ENDPOINT} label="Copy" compactMobile className="shrink-0" />
          </div>
        </div>
      </section>

      {/* 2. Open Full-Width 4-Column Hairline Telemetry Strip (breaks box-on-box repetition) */}
      <dl
        aria-label="Live Blood RPC telemetry"
        className="grid grid-cols-2 border-y border-white/10 lg:grid-cols-4 lg:divide-x lg:divide-white/10"
      >
        {kpiItems.map((item, idx) => (
          <div
            key={item.label}
            className={`min-w-0 px-3 py-3 sm:px-4 ${
              idx < 2 ? "max-lg:border-b max-lg:border-white/10" : ""
            } ${idx % 2 === 1 ? "max-lg:border-l max-lg:border-white/10" : ""}`}
          >
            <dt className="text-[12px] font-medium text-white/60">{item.label}</dt>
            <dd
              className={`mt-1 font-mono text-[18px] font-bold leading-tight tabular-nums sm:text-[20px] ${item.tone}`}
            >
              {item.value}
            </dd>
            <p className="mt-0.5 text-[12px] leading-snug text-white/60">{item.sub}</p>
          </div>
        ))}
      </dl>

      {/* 3. Live Priority Fee Oracle Panel */}
      <ExplorerSection
        title="Live Priority Fee Oracle"
        right={
          <span className="font-mono text-[12px] tabular-nums text-white/65">
            {fees?.slot
              ? `20-slot window${fees.samples ? ` · ${count(fees.samples)} paid txs` : ""} · ${
                  fees.source === "rpc-fallback" ? "Fallback RPC" : "blood-svm (0 external RPC)"
                }`
              : offline
                ? "Reconnecting to Blood SVM…"
                : "Reading live Blood SVM blocks…"}
          </span>
        }
      >
        {/* 5 hairline tier cells: clean horizontal rows on mobile (zero orphan Ultra), 5 equal columns on sm+ */}
        <dl className="grid grid-cols-1 gap-px border-b border-white/10 bg-white/10 sm:grid-cols-5">
          {effectiveTiers.map((item) => (
            <div
              key={item.name}
              title={`200,000 CU priority fee (${item.pct}) + 0.000005 SOL base signature fee`}
              className="relative flex min-w-0 items-center justify-between gap-3 bg-panel px-4 py-2.5 sm:block sm:px-4 sm:py-3"
            >
              {item.highlight && (
                <span aria-hidden className="absolute inset-x-0 top-0 hidden h-[2px] bg-blood sm:block" />
              )}
              <dt className="flex items-baseline gap-2 text-[12.5px] sm:justify-between sm:text-[12px]">
                <span className={item.highlight ? "font-semibold text-bone" : "font-medium text-white/75"}>
                  {item.name}
                </span>
                <span className="font-mono text-[12px] text-white/55">{item.pct}</span>
              </dt>
              <div className="text-right sm:mt-1.5 sm:text-left">
                <dd className={`font-mono text-[15.5px] font-bold leading-none tabular-nums sm:text-[18px] ${item.tone}`}>
                  {item.tier ? `${formatMicroLamports(item.tier.microLamportsPerCu)} µL/CU` : "—"}
                </dd>
                <p className="mt-1 font-mono text-[12px] tabular-nums text-white/60 sm:mt-1.5">
                  {item.tier ? `${formatSolAmount(item.tier.solPer200kCu)} / 200k CU` : "Awaiting sample"}
                </p>
              </div>
            </div>
          ))}
        </dl>

        {/* 30-slot log-scaled per-slot median priority fee bar chart */}
        <div className="px-4 py-3.5">
          <div className="mb-2.5 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 text-[12px]">
            <span className="text-white/65">Per-slot priority fee (last 30 SVM blocks · log scale)</span>
            <span className="font-mono text-[12px] tabular-nums text-white/55 sm:hidden">
              Peak {formatMicroLamports(chartMax)} µL/CU
            </span>
            <span className="font-mono text-[12px] tabular-nums text-white/85">
              {activeFeeBar
                ? `Slot #${count(activeFeeBar.slot)} · p50 ${formatMicroLamports(activeFeeBar.p50)} µL/CU${
                    activeFeeBar.p90 !== null ? ` · p90 ${formatMicroLamports(activeFeeBar.p90)}` : ""
                  }${activeFeeBar.paidTxs !== null ? ` · ${count(activeFeeBar.paidTxs)} paid` : ""}`
                : "Hover any slot bar to inspect p50 / p90"}
            </span>
          </div>

          {feeHistory.length > 0 ? (
            <div
              className="relative flex h-[96px] items-end gap-[3px] border-b border-white/12 pt-2"
              onMouseLeave={() => setHoveredBarIdx(null)}
            >
              {/* Subtle horizontal median reference hairline (log scale) */}
              {standardTier && chartMax > 0 && (
                <div
                  aria-hidden
                  style={{
                    bottom: `${Math.min(94, Math.max(12, logBarPct(standardTier.microLamportsPerCu, chartMax)))}%`,
                  }}
                  className="pointer-events-none absolute inset-x-0 border-t border-dashed border-white/20"
                />
              )}

              {feeHistory.map((point, idx) => {
                const p50Pct = logBarPct(point.p50, chartMax);
                const p90Pct =
                  point.p90 !== null ? Math.max(p50Pct, logBarPct(point.p90, chartMax)) : p50Pct;
                const isLatest = idx === feeHistory.length - 1;
                const isActive = hoveredBarIdx === idx;
                const tooltipText = `Slot #${count(point.slot)} · p50 ${formatMicroLamports(point.p50)} µL/CU${
                  point.p90 !== null ? ` · p90 ${formatMicroLamports(point.p90)} µL/CU` : ""
                }${point.paidTxs !== null ? ` · ${count(point.paidTxs)} paid txs` : ""}`;

                return (
                  <button
                    key={point.slot}
                    type="button"
                    title={tooltipText}
                    aria-label={tooltipText}
                    onMouseEnter={() => setHoveredBarIdx(idx)}
                    onFocus={() => setHoveredBarIdx(idx)}
                    onBlur={() => setHoveredBarIdx(null)}
                    className="group relative flex h-full min-w-0 flex-1 items-end focus:outline-none"
                  >
                    {point.p90 !== null && point.p90 > point.p50 && (
                      <span
                        aria-hidden
                        style={{ height: `${p90Pct}%` }}
                        className={`absolute inset-x-[22%] bottom-0 rounded-t-[2px] transition-colors ${
                          isActive ? "bg-white/30" : "bg-white/[0.15] group-hover:bg-white/25"
                        }`}
                      />
                    )}
                    <span
                      aria-hidden
                      style={{ height: `${p50Pct}%` }}
                      className={`relative block w-full rounded-t-[2px] border-t-2 transition-colors ${
                        isActive
                          ? "border-t-bone bg-bone/85"
                          : isLatest
                            ? "border-t-[#fda4af] bg-accent/80"
                            : "border-t-[#f43f5e] bg-blood/55 group-hover:bg-accent/70"
                      }`}
                    />
                  </button>
                );
              })}
            </div>
          ) : (
            <div className="relative flex h-[96px] items-end gap-[3px] border-b border-white/10 pt-2">
              {Array.from({ length: FEE_BAR_SLOTS }, (_, i) => (
                <span key={i} aria-hidden className="h-[6px] flex-1 bg-white/[0.06]" />
              ))}
              <p className="pointer-events-none absolute inset-0 flex items-center justify-center text-[12.5px] text-white/60">
                {offline
                  ? "Blood fee oracle temporarily unreachable — retrying every 3s."
                  : "Collecting live per-slot priority fees from verified Blood SVM blocks…"}
              </p>
            </div>
          )}

          <div className="mt-2 flex items-center justify-between gap-2 font-mono text-[12px] tabular-nums text-white/60">
            <span className="truncate">{feeHistory[0] ? `#${count(feeHistory[0].slot)}` : "Oldest slot"}</span>
            <span className="hidden shrink-0 sm:inline">Peak {formatMicroLamports(chartMax)} µL/CU (log)</span>
            <span className="truncate text-right">
              {feeHistory.length > 0 ? `#${count(feeHistory[feeHistory.length - 1].slot)}` : "Latest slot"}
            </span>
          </div>
        </div>
      </ExplorerSection>

      {/* 4. Two-Column Core Workbench: Playground + Live Push Stream */}
      <div
        id="playground"
        ref={playgroundRef}
        className="grid grid-cols-1 items-start gap-5 lg:grid-cols-[minmax(0,1.12fr)_minmax(0,0.88fr)] [&>*]:min-w-0"
      >
        {/* Left: Interactive JSON-RPC 2.0 & DAS Playground */}
        <ExplorerSection
          title="JSON-RPC 2.0 & DAS Playground"
          right={<span className="font-mono text-[12px] text-white/65">POST {RPC_ENDPOINT_HOST}</span>}
          className="flex min-w-0 flex-col"
          bodyClassName="flex flex-1 flex-col"
        >
          {/* Method selector + quick preset bar */}
          <div className="space-y-2.5 border-b border-white/10 bg-white/[0.015] px-4 py-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label htmlFor="rpc-method-selector" className="font-mono text-[12px] font-medium text-white/65">
                Method Preset ({PRESET_LIST.length} interactive · 70+ native RPC)
              </label>
              <select
                id="rpc-method-selector"
                value={activePreset}
                onChange={(e) => {
                  const key = e.target.value as PresetKey;
                  handleSelectPreset(key, key !== "sendTransaction");
                }}
                className="h-8 min-w-[230px] max-w-full rounded-[7px] border border-white/14 bg-ink px-2.5 font-mono text-[12px] text-bone focus:border-accent/65 focus:outline-none"
              >
                <optgroup label="Core, Fees & DAS">
                  {PRESET_LIST.filter((p) => p.group === "core").map((preset) => (
                    <option key={preset.key} value={preset.key}>
                      {preset.label}
                    </option>
                  ))}
                </optgroup>
                <optgroup label="Standard Solana JSON-RPC">
                  {PRESET_LIST.filter((p) => p.group === "standard").map((preset) => (
                    <option key={preset.key} value={preset.key}>
                      {preset.label}
                    </option>
                  ))}
                </optgroup>
                <optgroup label="Write Path & Forensics">
                  {PRESET_LIST.filter((p) => p.group === "write").map((preset) => (
                    <option key={preset.key} value={preset.key}>
                      {preset.label}
                    </option>
                  ))}
                </optgroup>
              </select>
            </div>

            <div className="flex flex-wrap gap-1.5">
              {QUICK_PRESETS.map((presetKey) => {
                const preset = PRESET_LIST.find((p) => p.key === presetKey)!;
                const selected = activePreset === preset.key;
                return (
                  <button
                    key={preset.key}
                    type="button"
                    onClick={() => handleSelectPreset(preset.key, preset.key !== "sendTransaction")}
                    className={`h-7 rounded-[7px] px-2.5 font-mono text-[12px] font-medium transition-colors ${
                      selected
                        ? "bg-blood/30 text-bone ring-1 ring-inset ring-accent/70"
                        : "bg-white/[0.05] text-white/75 hover:bg-white/[0.1] hover:text-white"
                    }`}
                  >
                    {preset.label}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Editable JSON Request */}
          <div className="p-4">
            <div className="mb-1.5 flex items-center justify-between gap-2 text-[12px]">
              <label htmlFor="rpc-request-editor" className="font-medium text-white/70">
                Request JSON
              </label>
              <span className="font-mono text-[12px] text-white/55">Ctrl+Enter to send</span>
            </div>

            <textarea
              id="rpc-request-editor"
              value={requestText}
              onChange={(e) => setRequestText(e.target.value)}
              onKeyDown={(e) => {
                if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
                  e.preventDefault();
                  void sendRpcRequest(requestText);
                }
              }}
              spellCheck={false}
              rows={9}
              className="block min-h-[176px] w-full resize-y rounded-[9px] border border-white/12 bg-ink px-3.5 py-3 font-mono text-[12.5px] leading-[1.5] text-bone transition-colors focus:border-accent/65 focus:outline-none"
            />

            <div className="mt-3 flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={sending}
                onClick={() => void sendRpcRequest(requestText)}
                className="inline-flex h-9 items-center gap-2 rounded-[8px] bg-blood px-4 text-[13px] font-semibold text-white transition-colors hover:bg-[#e52a35] disabled:cursor-wait disabled:opacity-65"
              >
                <Play size={14} weight="fill" aria-hidden />
                <span>{sending ? "Sending…" : "Send RPC"}</span>
              </button>

              <button
                type="button"
                onClick={handleFormatJson}
                className="inline-flex h-9 items-center rounded-[8px] border border-white/12 bg-white/[0.02] px-3 text-[12.5px] font-medium text-white/80 transition-colors hover:border-white/25 hover:text-white"
              >
                Format
              </button>

              <button
                type="button"
                onClick={() => void handleCopyCurl()}
                className={`inline-flex h-9 items-center gap-1.5 rounded-[8px] border border-white/12 bg-white/[0.02] px-3 text-[12.5px] font-medium transition-colors hover:border-white/25 ${
                  copiedCurl ? "border-up/40 text-up" : "text-white/80 hover:text-white"
                }`}
              >
                {copiedCurl ? <Check size={13} weight="bold" aria-hidden /> : <Copy size={13} weight="bold" aria-hidden />}
                <span>{copiedCurl ? "Copied curl" : "Copy curl"}</span>
              </button>
            </div>
          </div>

          {/* Live Response Output */}
          <div className="flex flex-1 flex-col border-t border-white/10 bg-[#080809]">
            <div className="flex items-start justify-between gap-3 border-b border-white/10 px-4 py-2 font-mono text-[12px] tabular-nums">
              <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3.5 gap-y-1">
                <span>
                  <span className="text-white/55">Status </span>
                  <span
                    className={
                      response.status === null
                        ? response.error
                          ? "text-down"
                          : "text-white/65"
                        : response.status >= 200 && response.status < 300
                          ? "font-semibold text-up"
                          : "font-semibold text-down"
                    }
                  >
                    {response.status !== null
                      ? `${response.status} ${response.statusText}`
                      : sending
                        ? "Pending…"
                        : response.error
                          ? response.statusText
                          : "—"}
                  </span>
                </span>

                <span>
                  <span className="text-white/55">Latency </span>
                  <span className="text-bone">
                    {response.latencyMs !== null
                      ? response.serverLatencyMs
                        ? `${response.latencyMs} ms (${/ms$/i.test(response.serverLatencyMs) ? response.serverLatencyMs : `${response.serverLatencyMs}ms`} srv)`
                        : `${response.latencyMs} ms`
                      : "—"}
                  </span>
                </span>

                <span>
                  <span className="text-white/55">Source </span>
                  <span className="text-accent">{response.source ?? "—"}</span>
                </span>

                <span>
                  <span className="text-white/55">RPC Calls </span>
                  <span
                    className={
                      response.rpcCalls === "0"
                        ? "font-semibold text-up"
                        : response.rpcCalls
                          ? "text-[#fbbf24]"
                          : "text-white/65"
                    }
                  >
                    {response.rpcCalls ?? "—"}
                  </span>
                </span>
              </div>

              {response.body && <CopyHashButton value={response.body} size={13} className="shrink-0" />}
            </div>

            <div className="min-h-[210px] max-h-[300px] flex-1 overflow-auto px-4 pt-3 pb-4">
              {response.error ? (
                <p className="font-mono text-[12.5px] leading-relaxed text-down">{response.error}</p>
              ) : response.body ? (
                <pre className="whitespace-pre-wrap break-words font-mono text-[12px] leading-[1.55]">
                  <JsonSyntaxView text={response.body} />
                </pre>
              ) : (
                <p className="font-mono text-[12.5px] text-white/55">
                  {sending ? `Calling ${RPC_ENDPOINT_HOST}…` : "Response JSON will appear here."}
                </p>
              )}
            </div>
          </div>
        </ExplorerSection>

        {/* Right: Live Push Stream Monitor (SSE & Native WebSocket) */}
        <ExplorerSection
          title="Live Push Stream"
          right={
            <div className="flex items-center gap-3 font-mono text-[12px] tabular-nums">
              <span className={`font-semibold ${streamStatusTone}`}>{streamStatusLabel}</span>
              <span className="text-white/60">
                {stream.eventsPerSec > 0 ? `${stream.eventsPerSec}/s · ` : ""}
                {count(stream.totalReceived)} events
              </span>
            </div>
          }
          className="flex min-w-0 flex-col"
          bodyClassName="flex flex-1 flex-col"
        >
          {/* Transport & Pause Controls */}
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/10 bg-white/[0.015] px-3.5 py-2.5">
            <div
              role="tablist"
              aria-label="Push stream transport"
              className="inline-flex items-center rounded-[8px] border border-white/10 bg-ink p-0.5"
            >
              <button
                type="button"
                role="tab"
                aria-selected={transport === "sse"}
                onClick={() => setTransport("sse")}
                className={`rounded-[6px] px-2.5 py-1 text-[12px] font-semibold transition-colors ${
                  transport === "sse" ? "bg-well text-bone" : "text-white/60 hover:text-white/90"
                }`}
              >
                SSE Stream
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={transport === "ws"}
                onClick={() => setTransport("ws")}
                className={`rounded-[6px] px-2.5 py-1 text-[12px] font-semibold transition-colors ${
                  transport === "ws" ? "bg-well text-bone" : "text-white/60 hover:text-white/90"
                }`}
              >
                Native WS
              </button>
            </div>

            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => setPaused((prev) => !prev)}
                className="inline-flex h-7 items-center gap-1.5 rounded-[7px] border border-white/12 bg-ink px-2.5 text-[12px] font-medium text-white/85 transition-colors hover:border-white/25 hover:text-white"
              >
                {paused ? <Play size={12} weight="fill" aria-hidden /> : <Pause size={12} weight="fill" aria-hidden />}
                <span>{paused ? "Resume" : "Pause"}</span>
              </button>

              <button
                type="button"
                onClick={stream.clear}
                aria-label="Clear stream events"
                title="Clear stream events"
                className="inline-grid size-7 place-items-center rounded-[7px] border border-white/12 bg-ink text-white/60 transition-colors hover:border-white/25 hover:text-white"
              >
                <Trash size={13} weight="bold" aria-hidden />
              </button>
            </div>
          </div>

          {/* Active transport endpoint strip */}
          <div className="flex items-center justify-between gap-2 border-b border-white/10 bg-white/[0.02] px-3.5 py-1.5 font-mono text-[12px] text-white/60">
            <span className="truncate">
              {transport === "sse" ? `GET ${SSE_PATH}` : WS_ENDPOINT}
            </span>
            <span className="shrink-0">latest {MAX_STREAM_ROWS} rows</span>
          </div>

          {/* Stream column header */}
          <div className="hidden border-b border-white/10 bg-white/[0.015] px-3.5 py-1.5 text-[12px] font-medium text-white/60 sm:grid sm:grid-cols-[52px_minmax(0,1fr)_96px_30px] sm:items-center sm:gap-2">
            <span>Kind</span>
            <span>Event</span>
            <span className="text-right">Slot</span>
            <span className="text-right">Age</span>
          </div>

          {/* Live event feed (14 rows on desktop, 7 + expand on mobile) */}
          {stream.events.length > 0 ? (
            <>
              <ul className="divide-y divide-white/[0.07]">
                {stream.events.slice(0, MAX_STREAM_ROWS).map((event, idx) => (
                  <StreamRow
                    key={event.id}
                    event={event}
                    nowMs={clockMs}
                    hiddenOnMobile={!showAllMobileStream && idx >= MOBILE_STREAM_ROWS}
                  />
                ))}
              </ul>
              {stream.events.length > MOBILE_STREAM_ROWS && (
                <button
                  type="button"
                  onClick={() => setShowAllMobileStream((prev) => !prev)}
                  className="block w-full border-t border-white/10 py-2.5 text-center font-mono text-[12px] font-medium text-accent transition-colors hover:bg-white/[0.03] sm:hidden"
                >
                  {showAllMobileStream
                    ? `Show fewer events`
                    : `Show all ${Math.min(stream.events.length, MAX_STREAM_ROWS)} events`}
                </button>
              )}
            </>
          ) : (
            <div className="flex flex-1 flex-col items-center justify-center px-5 py-12 text-center">
              <p className="text-[13.5px] font-semibold text-bone">
                {stream.status === "reconnecting" || stream.status === "error"
                  ? "Reconnecting to Blood push stream"
                  : stream.status === "paused"
                    ? "Stream paused"
                    : "Listening for live Blood push frames"}
              </p>
              <p className="mt-1.5 max-w-[34ch] text-[12.5px] leading-relaxed text-white/60">
                {transport === "sse"
                  ? "Verified blocks, swaps, terminal spoofs, SOL fundings, and priority-fee ticks stream here via /api/stream."
                  : "Live Blood Node WebSocket streams for slot, block, signature, account, logs, and program updates."}
              </p>
            </div>
          )}

          {/* Bare-typography WebSocket subscription capability line */}
          <div className="mt-auto border-t border-white/10 bg-white/[0.02] px-3.5 py-2 text-[12px] leading-relaxed text-white/60">
            <span className="font-medium text-white/75">WS streams:</span>{" "}
            <span className="font-mono text-white/85">bloodState</span> ·{" "}
            <span className="font-mono text-white/85">slot</span> ·{" "}
            <span className="font-mono text-white/85">block</span> ·{" "}
            <span className="font-mono text-white/85">signature</span> ·{" "}
            <span className="font-mono text-white/85">account</span> ·{" "}
            <span className="font-mono text-white/85">logs</span> ·{" "}
            <span className="font-mono text-white/85">program</span>{" "}
            <span className="font-mono text-white/55">(memcmp / dataSize)</span>
          </div>
        </ExplorerSection>
      </div>

      {/* 5. Live Blood RPC vs Public RPC Speed-Test Benchmark */}
      <RpcBenchmark />

      {/* 5b. Bare-Hairline Engine Spec Strip */}
      <dl
        aria-label="Wire, index, and verification pipeline specifications"
        className="grid grid-cols-1 border-y border-white/10 sm:grid-cols-2 lg:grid-cols-4 lg:divide-x lg:divide-white/10"
      >
        {WIRE_PIPELINE_SPECS.map((spec, idx) => (
          <div
            key={spec.label}
            className={`min-w-0 px-3 py-3 sm:px-4 ${
              idx < 2 ? "max-lg:border-b max-lg:border-white/10" : ""
            } ${idx === 2 ? "max-sm:border-b max-sm:border-white/10" : ""} ${
              idx % 2 === 1 ? "sm:max-lg:border-l sm:max-lg:border-white/10" : ""
            }`}
          >
            <dt className="text-[12px] font-medium text-white/55">{spec.label}</dt>
            <dd className="mt-1 font-mono text-[13.5px] font-semibold text-bone">{spec.value}</dd>
            <p className="mt-0.5 font-mono text-[12px] leading-snug text-white/60">{spec.sub}</p>
          </div>
        ))}
      </dl>

      {/* 6. Bottom 2-Column Band: Method Coverage Matrix + Drop-In Quickstart Tabs */}
      <div className="grid grid-cols-1 items-start gap-5 lg:grid-cols-[minmax(0,1.12fr)_minmax(0,0.88fr)] [&>*]:min-w-0">
        {/* Left: Method Support Matrix */}
        <ExplorerSection
          title="Method Coverage Matrix"
          right={<span className="font-mono text-[12px] text-white/60">70+ HTTP · 7 WS · gRPC</span>}
          className="min-w-0"
        >
          <div className="hidden border-b border-white/10 bg-white/[0.02] px-4 py-2 text-[12px] font-medium text-white/65 sm:grid sm:grid-cols-[minmax(0,1.25fr)_minmax(0,0.95fr)_104px] sm:items-center sm:gap-3">
            <span>Method</span>
            <span>Engine</span>
            <span className="text-right">Data Path</span>
          </div>

          <ul className="divide-y divide-white/[0.07]">
            {METHOD_MATRIX.map((row, idx) => {
              const costTone =
                row.cost === "Local NVMe"
                  ? "text-up"
                  : row.cost === "Blood-first"
                    ? "text-[#60a5fa]"
                    : "text-[#fbbf24]";

              const hiddenDesktop = !showAllMatrix && idx >= DESKTOP_MATRIX_ROWS;
              const hiddenMobileOnly = !showAllMatrix && idx >= MOBILE_MATRIX_ROWS && !hiddenDesktop;

              return (
                <li
                  key={row.method}
                  className={
                    hiddenDesktop
                      ? "hidden"
                      : `px-4 py-2.5 transition-colors hover:bg-blood/[0.08] sm:grid sm:grid-cols-[minmax(0,1.25fr)_minmax(0,0.95fr)_104px] sm:items-center sm:gap-3 sm:py-2 ${
                          hiddenMobileOnly ? "hidden" : ""
                        }`
                  }
                >
                  <div className="flex min-w-0 items-center justify-between gap-2 sm:block">
                    <div className="flex min-w-0 items-baseline gap-2">
                      {row.preset ? (
                        <button
                          type="button"
                          onClick={() => handleMatrixTry(row.preset!)}
                          title={`Load ${row.method} in playground`}
                          className="truncate text-left font-mono text-[12.5px] font-semibold text-bone transition-colors hover:text-accent"
                        >
                          {row.method}
                        </button>
                      ) : (
                        <span className="truncate font-mono text-[12.5px] font-semibold text-bone">
                          {row.method}
                        </span>
                      )}
                      {row.note && (
                        <span className="shrink-0 text-[12px] text-white/55">{row.note}</span>
                      )}
                    </div>
                    <span className={`shrink-0 font-mono text-[12px] font-semibold sm:hidden ${costTone}`}>
                      {row.cost}
                    </span>
                  </div>

                  <p
                    title={row.detail ?? row.engine}
                    className="mt-0.5 truncate text-[12px] text-white/65 sm:mt-0 sm:text-[12.5px] sm:text-white/75"
                  >
                    {row.engine}
                  </p>

                  <span className={`hidden whitespace-nowrap text-right font-mono text-[12px] font-semibold sm:block ${costTone}`}>
                    {row.cost}
                  </span>
                </li>
              );
            })}
          </ul>

          <button
            type="button"
            onClick={() => setShowAllMatrix((prev) => !prev)}
            className="block w-full border-t border-white/10 py-2.5 text-center font-mono text-[12px] font-medium text-accent transition-colors hover:bg-white/[0.03]"
          >
            {showAllMatrix ? "Show fewer methods" : `Show all ${METHOD_MATRIX.length} featured methods`}
          </button>

          <div className="border-t border-white/10 bg-white/[0.02] px-4 py-2.5 text-[12px] leading-relaxed text-white/65">
            <p>
              Also supported:{" "}
              <span className="font-mono text-white/85">getEpochInfo</span>,{" "}
              <span className="font-mono text-white/85">simulateTransaction</span>,{" "}
              <span className="font-mono text-white/85">getSignaturesForAddress</span>,{" "}
              <span className="font-mono text-white/85">getMultipleAccounts</span>,{" "}
              <span className="font-mono text-white/85">getTokenAccountBalance</span>,{" "}
              <span className="font-mono text-white/85">getTokenSupply</span>,{" "}
              <span className="font-mono text-white/85">sendJitoTransaction</span>,{" "}
              <span className="font-mono text-white/85">blood_getPriorityFees</span>,{" "}
              <span className="font-mono text-white/85">blood_getSchedule</span>,{" "}
              <span className="font-mono text-white/85">blood_getLive</span>,{" "}
              <span className="font-mono text-white/85">blood_getExplorerOverview</span>,{" "}
              <span className="font-mono text-white/85">blood_getTerminalSpoofs</span>,{" "}
              <span className="font-mono text-white/85">blood_getProof</span>,{" "}
              <span className="font-mono text-white/85">blood_getEpochValidators</span>,{" "}
              <span className="font-mono text-white/85">getCompressedAccount</span>,{" "}
              <span className="font-mono text-white/85">getCompressedAccountProof</span>,{" "}
              <span className="font-mono text-white/85">blood_verifyGroth16</span>
            </p>
            <p className="mt-1">
              Live WS streams:{" "}
              <span className="font-mono text-white/85">slotSubscribe</span>,{" "}
              <span className="font-mono text-white/85">blockSubscribe</span>,{" "}
              <span className="font-mono text-white/85">signatureSubscribe</span>,{" "}
              <span className="font-mono text-white/85">accountSubscribe</span>,{" "}
              <span className="font-mono text-white/85">logsSubscribe</span>,{" "}
              <span className="font-mono text-white/85">programSubscribe</span>{" "}
              <span className="font-mono text-white/55">(memcmp / dataSize)</span>
            </p>
          </div>
        </ExplorerSection>

        {/* Right: Drop-In Quickstart Tabs + Response Header Reference */}
        <div className="min-w-0 space-y-5">
          <ExplorerSection
            title="Drop-In Quickstart"
            right={<CopyHashButton value={snippets[snippetTab]} label="Copy" />}
            className="min-w-0"
          >
            <div
              role="tablist"
              aria-label="Quickstart code language"
              className="flex flex-wrap gap-1.5 border-b border-white/10 bg-white/[0.015] px-3.5 py-2.5"
            >
              {QUICKSTART_TABS.map((tab) => {
                const active = snippetTab === tab.key;
                return (
                  <button
                    key={tab.key}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    onClick={() => setSnippetTab(tab.key)}
                    className={`h-7 rounded-[7px] px-2.5 font-mono text-[12px] font-medium transition-colors ${
                      active
                        ? "bg-blood/30 text-bone ring-1 ring-inset ring-accent/70"
                        : "bg-white/[0.05] text-white/70 hover:bg-white/[0.1] hover:text-white"
                    }`}
                  >
                    {tab.label}
                  </button>
                );
              })}
            </div>

            <div className="max-w-full overflow-x-auto bg-[#080809] p-3 sm:p-4">
              <pre className="w-max min-w-full font-mono text-[12px] leading-[1.6] text-white/90">
                <code>{snippets[snippetTab]}</code>
              </pre>
            </div>
          </ExplorerSection>

          <ExplorerSection title="Response Verification & Protocol Guarantees" className="min-w-0">
            <dl className="divide-y divide-white/[0.07] text-[12.5px]">
              <div className="flex flex-col gap-1 px-4 py-2.5 sm:grid sm:grid-cols-[184px_minmax(0,1fr)] sm:items-baseline sm:gap-4">
                <dt className="whitespace-nowrap font-mono font-semibold text-accent">X-Blood-Source</dt>
                <dd className="text-white/80">
                  Serving engine (<span className="font-mono text-bone">blood-node</span>,{" "}
                  <span className="font-mono text-bone">blood-svm</span>,{" "}
                  <span className="font-mono text-bone">blood-state</span>,{" "}
                  <span className="font-mono text-bone">blood-quic</span>, or{" "}
                  <span className="font-mono text-bone">rpc-fallback</span>).
                </dd>
              </div>
              <div className="flex flex-col gap-1 px-4 py-2.5 sm:grid sm:grid-cols-[184px_minmax(0,1fr)] sm:items-baseline sm:gap-4">
                <dt className="whitespace-nowrap font-mono font-semibold text-up">X-Blood-Rpc-Calls</dt>
                <dd className="text-white/80">
                  Upstream third-party RPC calls made (<span className="font-mono text-bone">0</span> on verified local NVMe/P2P hits;{" "}
                  <span className="font-mono text-bone">&ge; 1</span> on unexecuted replay fallback).
                </dd>
              </div>
              <div className="flex flex-col gap-1 px-4 py-2.5 sm:grid sm:grid-cols-[184px_minmax(0,1fr)] sm:items-baseline sm:gap-4">
                <dt className="whitespace-nowrap font-mono font-semibold text-bone">X-Blood-Latency-Ms</dt>
                <dd className="text-white/80">
                  Server-side execution duration in milliseconds across single or batch JSON-RPC calls.
                </dd>
              </div>
              <div className="flex flex-col gap-1 px-4 py-2.5 sm:grid sm:grid-cols-[184px_minmax(0,1fr)] sm:items-baseline sm:gap-4">
                <dt className="whitespace-nowrap font-mono font-semibold text-bone">Commitment &amp; Limits</dt>
                <dd className="text-white/80">
                  Supports <span className="font-mono text-bone">processed</span>,{" "}
                  <span className="font-mono text-bone">confirmed</span>, and{" "}
                  <span className="font-mono text-bone">finalized</span>; per-IP rate limiting returns{" "}
                  <span className="font-mono text-bone">429 / -32005</span>.
                </dd>
              </div>
              <div className="flex flex-col gap-1 px-4 py-2.5 sm:grid sm:grid-cols-[184px_minmax(0,1fr)] sm:items-baseline sm:gap-4">
                <dt className="whitespace-nowrap font-mono font-semibold text-bone">Honest State &amp; GPA</dt>
                <dd className="text-white/80">
                  Oversized <span className="font-mono text-bone">getProgramAccounts</span> returns{" "}
                  <span className="font-mono text-bone">-32005</span> directing to{" "}
                  <span className="font-mono text-bone">getProgramAccountsV2</span> (never silently truncates); unexecuted txs never receive synthetic{" "}
                  <span className="font-mono text-bone">err: null</span>, and stale balances never masquerade as authoritative.
                </dd>
              </div>
            </dl>
          </ExplorerSection>
        </div>
      </div>
    </div>
  );
}

/** One compact row in the Live Push Stream monitor. */
function StreamRow({
  event,
  nowMs,
  hiddenOnMobile = false,
}: {
  event: StreamEvent;
  nowMs: number;
  hiddenOnMobile?: boolean;
}) {
  const txKind = typeof event.payload.kind === "string" ? event.payload.kind.toLowerCase() : "";

  let label = "Event";
  let kindTone = "text-white/80";

  if (event.channel === "spoofs") {
    label = "Spoof";
    kindTone = "text-[#fbbf24]";
  } else if (event.channel === "fundings") {
    label = "Fund";
    kindTone = "text-[#60a5fa]";
  } else if (event.channel === "fees") {
    label = "Fee";
    kindTone = "text-accent";
  } else if (event.channel === "blocks") {
    label = "Block";
    kindTone = "text-bone";
  } else if (event.channel === "slot") {
    label = txKind === "signature" ? "Sig" : "Slot";
    kindTone = txKind === "signature" ? "text-up" : "text-white/80";
  } else if (event.channel === "swaps") {
    if (txKind === "sell") {
      label = "Sell";
      kindTone = "text-down";
    } else if (txKind === "create" || txKind === "launch") {
      label = "Launch";
      kindTone = "text-[#fbbf24]";
    } else {
      label = "Buy";
      kindTone = "text-up";
    }
  }

  const ageText = age(Math.max(0, Math.floor((nowMs - event.at) / 1000)));
  const isSpoof = event.channel === "spoofs";
  const compactText = compactStreamSummary(event);

  return (
    <li
      className={`px-3.5 py-2 sm:grid sm:grid-cols-[52px_minmax(0,1fr)_96px_30px] sm:items-center sm:gap-2 ${
        isSpoof ? "border-l-2 border-l-[#fbbf24] bg-[#fbbf24]/[0.045] pl-3" : ""
      } ${hiddenOnMobile ? "hidden sm:grid" : ""}`}
    >
      {/* Mobile top row / Desktop Col 1: Bare kind label */}
      <div className="flex items-center justify-between gap-2 sm:block">
        <span className={`font-mono text-[12px] font-semibold ${kindTone}`}>{label}</span>
        <span className="font-mono text-[12px] tabular-nums text-white/60 sm:hidden">
          {event.slot > 0 ? `#${count(event.slot)} · ` : ""}
          {ageText}
        </span>
      </div>

      {/* Compact Event Summary */}
      <p title={event.summary} className="mt-0.5 truncate font-mono text-[12px] text-white/85 sm:mt-0">
        {compactText}
      </p>

      {/* Desktop Slot (full unclipped slot number) */}
      <div className="hidden text-right sm:block">
        {event.slot > 0 ? (
          <Link
            href={`/explorer/block/${event.slot}`}
            title={`Slot #${count(event.slot)}`}
            className="whitespace-nowrap font-mono text-[12px] tabular-nums text-white/65 transition-colors hover:text-white"
          >
            #{count(event.slot)}
          </Link>
        ) : (
          <span className="font-mono text-[12px] text-white/40">—</span>
        )}
      </div>

      {/* Desktop Age */}
      <span className="hidden text-right font-mono text-[12px] tabular-nums text-white/60 sm:block">
        {ageText}
      </span>
    </li>
  );
}
