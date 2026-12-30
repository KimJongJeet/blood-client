"use client";

import {
  ArrowUpRight,
  Check,
  Copy,
  Pause,
  Play,
  Trash,
} from "@phosphor-icons/react";
import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Banner } from "@/components/Banner";
import {
  CopyHashButton,
  ExplorerSection,
} from "@/components/explorer/ExplorerParts";
import {
  bloodSocket,
  type BloodStateSnapshot,
  getBloodStateSnapshot,
  subscribeBloodState,
} from "@/lib/blood-socket";
import { toClipboard } from "@/lib/clipboard";
import { count } from "@/lib/format";

// --- PURE_TESTABLE_BEGIN ---

export const SHREDSTREAM_ENDPOINT = "https://shreds.bloodclient.app";
export const SHREDSTREAM_GRPC_HOST = "shreds.bloodclient.app:443";
export const SHREDSTREAM_METHOD = "shredstream.ShredstreamProxy/SubscribeEntries";
export const SHREDSTREAM_RS_FEC_MODE = "GF(2^8) 32+32";
export const SHREDSTREAM_TELEMETRY_URL = "https://rpc.bloodclient.app/v1/shreds";
export const JITO_DEPRECATED_ENDPOINT = "https://amsterdam.mainnet.block-engine.jito.wtf:443";
export const PROGRAM_FILTER_HEADER = "x-blood-program-filter";

export type MigrationLang = "rust" | "typescript" | "grpcurl";

export interface ShredProgramSpec {
  id: string;
  name: string;
  shortLabel: string;
  programId: string;
  category: string;
}

export const SHRED_PROGRAMS: readonly ShredProgramSpec[] = [
  {
    id: "pumpfun",
    name: "Pump.fun",
    shortLabel: "Pump.fun",
    programId: "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P",
    category: "Bonding Curve",
  },
  {
    id: "pumpswap",
    name: "PumpSwap",
    shortLabel: "PumpSwap",
    programId: "pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA",
    category: "AMM Pool",
  },
  {
    id: "raydium",
    name: "Raydium AMM v4",
    shortLabel: "Raydium",
    programId: "675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8",
    category: "AMM Pool",
  },
  {
    id: "meteora",
    name: "Meteora DLMM",
    shortLabel: "Meteora",
    programId: "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo",
    category: "DLMM Pool",
  },
  {
    id: "jupiter",
    name: "Jupiter v6",
    shortLabel: "Jupiter",
    programId: "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4",
    category: "Aggregator",
  },
  {
    id: "bloodamm",
    name: "Blood AMM",
    shortLabel: "Blood AMM",
    programId: "PLafnwrJGwLXdytfQE37dTrVnjRii9gbGUkt88ioFqm",
    category: "Native AMM",
  },
] as const;

export interface ProgramFilterHeaderResult {
  headerName: string;
  headerValue: string;
  programIds: string[];
  selectedNames: string[];
  count: number;
}

export interface LiveBandwidthSavings {
  available: boolean;
  savedPct: number | null;
  keptPct: number | null;
  savedBytes: number | null;
  filteredBytes: number | null;
  totalBytes: number | null;
}

export interface ShredFecEntry {
  id: string;
  slot: number;
  fecSet: number;
  rsFecRecovered: boolean;
  recoveredShreds: number | null;
  entriesBytes: number;
  txCount: number;
  fecLatencyUs: number | null;
  arrivalLeadMs: number | null;
  observedAt: number;
  source: "shreds";
}

export interface ShredsTelemetry {
  slot: number;
  fecSetsTotal: number | null;
  rsFecRecoveredTotal: number | null;
  recoveryRatePct: number | null;
  setsPerSec: number | null;
  medianLeadMs: number | null;
  subscribers: number | null;
  totalBytes: number | null;
  filteredBytes: number | null;
  totalTransactions: number | null;
  entries: ShredFecEntry[];
}

const PROGRAM_BY_ID = new Map<string, ShredProgramSpec>(
  SHRED_PROGRAMS.map((p) => [p.id, p]),
);

function asObj(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asNonNegNum(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value.trim());
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  return null;
}

function asFiniteNum(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value.trim());
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function asNonNegInt(value: unknown): number | null {
  const n = asNonNegNum(value);
  return n !== null ? Math.floor(n) : null;
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

/**
 * Builds the `x-blood-program-filter` gRPC metadata header from selected program IDs or preset keys.
 * Preserves canonical ordering from `SHRED_PROGRAMS` and deduplicates repeated inputs.
 */
export function buildProgramFilterHeader(
  selectedIds: readonly string[],
): ProgramFilterHeaderResult {
  const wanted = new Set<string>();
  for (const raw of selectedIds) {
    const key = raw.trim();
    if (!key) continue;
    if (PROGRAM_BY_ID.has(key)) {
      wanted.add(key);
    } else {
      const byPubkey = SHRED_PROGRAMS.find((p) => p.programId === key);
      if (byPubkey) wanted.add(byPubkey.id);
    }
  }

  const ordered = SHRED_PROGRAMS.filter((p) => wanted.has(p.id));
  const programIds = ordered.map((p) => p.programId);
  const selectedNames = ordered.map((p) => p.shortLabel);

  return {
    headerName: PROGRAM_FILTER_HEADER,
    headerValue: programIds.join(","),
    programIds,
    selectedNames,
    count: programIds.length,
  };
}

/**
 * Computes exact downstream byte savings strictly from live API counters when both
 * numerator (`filteredBytes`) and denominator (`totalBytes`) are strictly positive.
 * Never invents hardcoded percentage shares or synthetic MB/s estimates.
 */
export function computeLiveBandwidthSavings(
  filteredBytes: number | null,
  totalBytes: number | null,
): LiveBandwidthSavings {
  if (
    filteredBytes === null ||
    totalBytes === null ||
    !Number.isFinite(filteredBytes) ||
    !Number.isFinite(totalBytes) ||
    filteredBytes <= 0 ||
    totalBytes <= 0 ||
    filteredBytes > totalBytes
  ) {
    return {
      available: false,
      savedPct: null,
      keptPct: null,
      savedBytes: null,
      filteredBytes: filteredBytes !== null && filteredBytes > 0 ? filteredBytes : null,
      totalBytes: totalBytes !== null && totalBytes > 0 ? totalBytes : null,
    };
  }

  const keptPct = round1((filteredBytes / totalBytes) * 100);
  const savedPct = round1(((totalBytes - filteredBytes) / totalBytes) * 100);
  const savedBytes = Math.max(0, totalBytes - filteredBytes);

  return {
    available: true,
    savedPct,
    keptPct,
    savedBytes,
    filteredBytes,
    totalBytes,
  };
}

/**
 * Computes a live percentage ratio only when both numerator and denominator are strictly > 0.
 */
export function computeLiveRatioPct(
  numerator: number | null,
  denominator: number | null,
): number | null {
  if (
    numerator === null ||
    denominator === null ||
    !Number.isFinite(numerator) ||
    !Number.isFinite(denominator) ||
    numerator <= 0 ||
    denominator <= 0
  ) {
    return null;
  }
  return round1(Math.min(100, (numerator / denominator) * 100));
}

/**
 * Generates copy-pasteable 1-line drop-in Jito ShredStream migration snippets in Rust (`tonic`),
 * TypeScript (`@grpc/grpc-js`), and `grpcurl`, dynamically embedding `x-blood-program-filter`.
 */
export function buildMigrationSnippets(
  selectedIds: readonly string[],
): Record<MigrationLang, string> {
  const filter = buildProgramFilterHeader(selectedIds);
  const hasFilter = filter.count > 0;
  const commentLabel = hasFilter ? filter.selectedNames.join(", ") : "full unfiltered stream";

  const rust = hasFilter
    ? `use tonic::{metadata::MetadataValue, Request};
use jito_protos::shredstream::{
    shredstream_proxy_client::ShredstreamProxyClient,
    SubscribeEntriesRequest,
};

// Replace deprecated jito-labs/shredstream-proxy with 1 line:
let mut client = ShredstreamProxyClient::connect(
    "${SHREDSTREAM_ENDPOINT}"
).await?;

let mut req = Request::new(SubscribeEntriesRequest {});
// Server-side filter (${commentLabel}):
req.metadata_mut().insert(
    "${PROGRAM_FILTER_HEADER}",
    MetadataValue::try_from(
        "${filter.headerValue}"
    )?,
);

let mut stream = client.subscribe_entries(req).await?.into_inner();
while let Some(entry) = stream.message().await? {
    println!("slot={} bytes={}", entry.slot, entry.entries.len());
}`
    : `use tonic::Request;
use jito_protos::shredstream::{
    shredstream_proxy_client::ShredstreamProxyClient,
    SubscribeEntriesRequest,
};

// Replace deprecated jito-labs/shredstream-proxy with 1 line:
let mut client = ShredstreamProxyClient::connect(
    "${SHREDSTREAM_ENDPOINT}"
).await?;

let req = Request::new(SubscribeEntriesRequest {});
let mut stream = client.subscribe_entries(req).await?.into_inner();
while let Some(entry) = stream.message().await? {
    println!("slot={} bytes={}", entry.slot, entry.entries.len());
}`;

  const typescript = hasFilter
    ? `import * as grpc from "@grpc/grpc-js";
import { ShredstreamProxyClient } from "./generated/shredstream";

// Replace deprecated jito-labs/shredstream-proxy with 1 line:
const client = new ShredstreamProxyClient(
  "${SHREDSTREAM_GRPC_HOST}",
  grpc.credentials.createSsl(),
);

// Server-side filter (${commentLabel}):
const metadata = new grpc.Metadata();
metadata.add(
  "${PROGRAM_FILTER_HEADER}",
  "${filter.headerValue}",
);

const stream = client.SubscribeEntries({}, metadata);
stream.on("data", (entry: { slot: string; entries: Buffer }) => {
  console.log({ slot: entry.slot, bytes: entry.entries.length });
});`
    : `import * as grpc from "@grpc/grpc-js";
import { ShredstreamProxyClient } from "./generated/shredstream";

// Replace deprecated jito-labs/shredstream-proxy with 1 line:
const client = new ShredstreamProxyClient(
  "${SHREDSTREAM_GRPC_HOST}",
  grpc.credentials.createSsl(),
);

const stream = client.SubscribeEntries({});
stream.on("data", (entry: { slot: string; entries: Buffer }) => {
  console.log({ slot: entry.slot, bytes: entry.entries.length });
});`;

  const grpcurl = hasFilter
    ? `# Server-side filter (${commentLabel})
grpcurl -d '{}' \\
  -H "${PROGRAM_FILTER_HEADER}: ${filter.headerValue}" \\
  ${SHREDSTREAM_GRPC_HOST} \\
  ${SHREDSTREAM_METHOD}`
    : `# Full unfiltered mainnet entry stream
grpcurl -d '{}' \\
  ${SHREDSTREAM_GRPC_HOST} \\
  ${SHREDSTREAM_METHOD}`;

  return { rust, typescript, grpcurl };
}

function parseSingleFecEntry(raw: unknown, idx: number, nowMs: number): ShredFecEntry | null {
  const obj = asObj(raw);
  if (!obj) return null;

  const slot = asNonNegInt(obj.slot ?? obj.s);
  if (slot === null || slot <= 0) return null;

  const fecSet =
    asNonNegInt(obj.fecSet ?? obj.fec_set ?? obj.fecSetIndex ?? obj.fec_set_index ?? obj.set) ?? 0;

  const explicitRecoveredShreds = asNonNegInt(
    obj.recoveredShreds ??
      obj.recovered_shreds ??
      obj.rsFecRecoveredCount ??
      obj.codingRecovered ??
      obj.coding_recovered,
  );

  const rsFlag = obj.rsFecRecovered ?? obj.rs_fec_recovered ?? obj.recovered ?? obj.fecRecovered;
  const rsFecRecovered =
    typeof rsFlag === "boolean"
      ? rsFlag
      : typeof rsFlag === "number"
        ? rsFlag > 0
        : (explicitRecoveredShreds ?? 0) > 0;

  const entriesBytes =
    asNonNegInt(
      obj.entriesBytes ?? obj.entries_bytes ?? obj.bytes ?? obj.payloadBytes ?? obj.payload_bytes,
    ) ?? 0;

  const txCount =
    asNonNegInt(obj.txCount ?? obj.tx_count ?? obj.txs ?? obj.transactions) ?? 0;

  const fecLatencyUs = asNonNegInt(obj.fecLatencyUs ?? obj.fec_latency_us);

  const arrivalLeadMs = asFiniteNum(
    obj.arrivalLeadMs ?? obj.arrival_lead_ms ?? obj.leadMs ?? obj.lead_ms ?? obj.lead,
  );

  const rawTs = asNonNegNum(obj.at ?? obj.ts ?? obj.timestamp ?? obj.observedAt ?? obj.observed_at);
  const observedAt =
    rawTs !== null ? (rawTs > 1e12 ? Math.round(rawTs) : Math.round(rawTs * 1000)) : nowMs - idx * 40;

  return {
    id: `shred-${slot}-${fecSet}`,
    slot,
    fecSet,
    rsFecRecovered,
    recoveredShreds:
      rsFecRecovered && explicitRecoveredShreds !== null && explicitRecoveredShreds > 0
        ? explicitRecoveredShreds
        : null,
    entriesBytes,
    txCount,
    fecLatencyUs: fecLatencyUs !== null && fecLatencyUs > 0 ? fecLatencyUs : null,
    arrivalLeadMs: arrivalLeadMs !== null ? round1(arrivalLeadMs) : null,
    observedAt,
    source: "shreds",
  };
}

/**
 * Parses live `/v1/shreds` telemetry payloads (supporting both camelCase and snake_case fields).
 */
export function parseShredsTelemetry(raw: unknown, nowMs = Date.now()): ShredsTelemetry | null {
  const obj = asObj(raw);
  if (!obj) return null;

  const rawList =
    (Array.isArray(obj.entries) && obj.entries) ||
    (Array.isArray(obj.recentBatches) && obj.recentBatches) ||
    (Array.isArray(obj.recent_batches) && obj.recent_batches) ||
    (Array.isArray(obj.recent) && obj.recent) ||
    (Array.isArray(obj.sets) && obj.sets) ||
    (Array.isArray(obj.fecSets) && obj.fecSets) ||
    (Array.isArray(obj.fec_sets) && obj.fec_sets) ||
    (Array.isArray(obj.stream) && obj.stream) ||
    [];

  const entries = rawList
    .map((item, idx) => parseSingleFecEntry(item, idx, nowMs))
    .filter((item): item is ShredFecEntry => item !== null)
    .sort((a, b) => (b.slot !== a.slot ? b.slot - a.slot : b.fecSet - a.fecSet))
    .slice(0, 32);

  const topSlot =
    asNonNegInt(obj.slot ?? obj.headSlot ?? obj.head_slot ?? obj.latestSlot ?? obj.latest_slot) ??
    (entries[0]?.slot ?? 0);

  const fecSetsTotal = asNonNegInt(
    obj.fecSetsTotal ??
      obj.fec_sets_total ??
      obj.totalFecSets ??
      obj.total_fec_sets ??
      obj.totalBatches ??
      obj.total_batches ??
      obj.setsTotal,
  );
  const rsFecRecoveredTotal = asNonNegInt(
    obj.rsFecRecoveredTotal ??
      obj.rs_fec_recovered_total ??
      obj.fecRecoveredBatches ??
      obj.fec_recovered_batches ??
      obj.recoveredTotal ??
      obj.recovered_total ??
      obj.fecRecovered,
  );

  const explicitRecoveryPct = asNonNegNum(
    obj.recoveryRatePct ?? obj.recovery_rate_pct ?? obj.recoveryRate ?? obj.recovery_rate,
  );
  const recoveryRatePct =
    explicitRecoveryPct !== null
      ? round1(explicitRecoveryPct)
      : computeLiveRatioPct(rsFecRecoveredTotal, fecSetsTotal);

  const setsPerSec = asNonNegNum(
    obj.setsPerSec ?? obj.sets_per_sec ?? obj.rate ?? obj.entryRate,
  );
  const medianLeadMs = asFiniteNum(
    obj.medianLeadMs ?? obj.median_lead_ms ?? obj.leadMs ?? obj.lead_ms,
  );
  const subscribers = asNonNegInt(
    obj.subscribers ?? obj.activeSubscribers ?? obj.active_subscribers ?? obj.clients,
  );
  const totalBytes = asNonNegInt(obj.totalBytes ?? obj.total_bytes);
  const filteredBytes = asNonNegInt(
    obj.filteredBytes ?? obj.filtered_bytes ?? obj.matchedBytes ?? obj.matched_bytes,
  );
  const totalTransactions = asNonNegInt(obj.totalTransactions ?? obj.total_transactions);

  if (
    topSlot <= 0 &&
    entries.length === 0 &&
    fecSetsTotal === null &&
    rsFecRecoveredTotal === null &&
    medianLeadMs === null
  ) {
    return null;
  }

  return {
    slot: topSlot,
    fecSetsTotal,
    rsFecRecoveredTotal,
    recoveryRatePct,
    setsPerSec: setsPerSec !== null ? round1(setsPerSec) : null,
    medianLeadMs: medianLeadMs !== null ? round1(medianLeadMs) : null,
    subscribers,
    totalBytes,
    filteredBytes,
    totalTransactions,
    entries,
  };
}

export function formatEntryBytes(bytes: number | null): string {
  if (bytes === null || !Number.isFinite(bytes) || bytes <= 0) return "—";
  if (bytes >= 1_000_000_000) return `${(bytes / 1_000_000_000).toFixed(2)} GB`;
  if (bytes >= 1_000_000) return `${(bytes / 1_000_000).toFixed(2)} MB`;
  if (bytes >= 1_000) return `${(bytes / 1_000).toFixed(1)} KB`;
  return `${Math.round(bytes)} B`;
}

// --- PURE_TESTABLE_END ---

const SHREDS_HERO_ART = `
........................
..cccccccccccccccccccc..
..c111111111111111111c..
..c18818811111dd11dd1c..
..c18818811a11dd11dd1c..
..c11111111a111111111c..
..c1991991aaa1cc11cc1c..
..c19919911a11cc11cc1c..
..cbbbbbbbbbbbbbbbbbbc..
..c111111111111111111c..
..c1d9118888888811dd1c..
..c111111111111111111c..
..c1888811999911aaaa1c..
..c111111111111111111c..
..bbbbbbbbbbbbbbbbbbbb..
......cc........cc......
.....c88c......c88c.....
....c89a8c....c89a8c....
.....c88c......c88c.....
......cc........cc......
........................
........................`;

const LANG_TABS: readonly { key: MigrationLang; label: string }[] = [
  { key: "rust", label: "Rust (tonic)" },
  { key: "typescript", label: "TypeScript (@grpc/grpc-js)" },
  { key: "grpcurl", label: "grpcurl" },
];

const TRADING_CORE_IDS = ["pumpfun", "pumpswap", "raydium", "meteora"] as const;
const MAX_TABLE_ROWS = 20;
const SHREDS_POLL_MS = 2_000;
const LIVE_SLOT_POLL_MS = 3_500;

function parseSlotNotification(raw: string): { slot: number; parent: number | null } | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    const msg = asObj(parsed);
    if (!msg || msg.method !== "slotNotification") return null;
    const params = asObj(msg.params);
    const result = asObj(params?.result);
    const slot = asNonNegInt(result?.slot);
    if (slot === null || slot <= 0) return null;
    return { slot, parent: asNonNegInt(result?.parent) };
  } catch {
    return null;
  }
}

function compactCount(value: number): string {
  if (value >= 1_000_000_000) return `${(value / 1_000_000_000).toFixed(2)}B`;
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`;
  return String(Math.round(value));
}

function leadBarPct(leadMs: number | null, maxLeadMs: number): number {
  if (leadMs === null || !Number.isFinite(leadMs) || leadMs <= 0) return 0;
  return Math.max(8, Math.min(100, Math.round((leadMs / Math.max(maxLeadMs, 1)) * 100)));
}

/**
 * Post-Jito-sunset drop-in ShredStream workbench (`/shreds`).
 * Polls `https://rpc.bloodclient.app/v1/shreds` for real FEC entry batches and live counters.
 * Never fabricates bandwidth percentages, byte counts, or arrival lead times.
 */
export function ShredStreamClient() {
  const [selectedPrograms, setSelectedPrograms] = useState<string[]>([
    ...TRADING_CORE_IDS,
  ]);
  const [langTab, setLangTab] = useState<MigrationLang>("rust");
  const [paused, setPaused] = useState(false);
  const [copiedHeader, setCopiedHeader] = useState(false);
  const [copiedSnippet, setCopiedSnippet] = useState(false);

  const [telemetry, setTelemetry] = useState<ShredsTelemetry | null>(null);
  const [feedMode, setFeedMode] = useState<"connecting" | "shreds" | "awaiting">("connecting");
  const [liveSlot, setLiveSlot] = useState<number>(0);
  const [liveNodes, setLiveNodes] = useState<number>(0);
  const [liveRttMs, setLiveRttMs] = useState<number | null>(null);
  const [wsConnected, setWsConnected] = useState(false);
  const [entries, setEntries] = useState<ShredFecEntry[]>([]);

  const pausedRef = useRef(paused);
  const copyHeaderTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const copySnippetTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    pausedRef.current = paused;
  }, [paused]);

  useEffect(() => {
    return () => {
      clearTimeout(copyHeaderTimerRef.current);
      clearTimeout(copySnippetTimerRef.current);
    };
  }, []);

  const mergeEntries = useCallback((incoming: readonly ShredFecEntry[]) => {
    if (pausedRef.current || incoming.length === 0) return;
    setEntries((prev) => {
      const byId = new Map<string, ShredFecEntry>();
      for (const row of incoming) {
        byId.set(row.id, row);
      }
      for (const row of prev) {
        if (!byId.has(row.id)) byId.set(row.id, row);
      }
      return [...byId.values()]
        .sort((a, b) => (b.slot !== a.slot ? b.slot - a.slot : b.fecSet - a.fecSet))
        .slice(0, MAX_TABLE_ROWS);
    });
  }, []);

  // 1. Live WebSocket `slotSubscribe` + `bloodStateSubscribe` strictly for live chain head slot.
  useEffect(() => {
    let cancelled = false;
    let slotSubId: number | null = null;
    let slotReqId: number | null = null;
    let activeTransport: {
      readonly readyState: number;
      send: (data: string) => void;
      nextId: () => number;
    } | null = null;

    const applySnapshot = (snap: BloodStateSnapshot) => {
      if (cancelled) return;
      if (snap.slot !== null && snap.slot > 0) {
        setLiveSlot((prev) => Math.max(prev, snap.slot!));
      }
      const liveRec = asObj(snap.live);
      if (liveRec) {
        const nodes = asNonNegInt(liveRec.nodes);
        const rtt = asNonNegNum(liveRec.rtt);
        if (nodes !== null && nodes > 0) setLiveNodes(nodes);
        if (rtt !== null && rtt > 0) setLiveRttMs(round1(rtt));
      }
    };

    const unsubState = subscribeBloodState(applySnapshot);
    applySnapshot(getBloodStateSnapshot());

    const detach = bloodSocket.attachConsumer({
      onOpen: (transport) => {
        if (cancelled) return;
        activeTransport = transport;
        setWsConnected(true);
        const id = transport.nextId();
        slotReqId = id;
        try {
          transport.send(
            JSON.stringify({
              jsonrpc: "2.0",
              id,
              method: "slotSubscribe",
            }),
          );
        } catch {
          slotReqId = null;
        }
      },
      onMessage: (raw) => {
        if (cancelled) return;
        const slotFrame = parseSlotNotification(raw);
        if (!slotFrame) {
          if (slotReqId !== null) {
            try {
              const ack = asObj(JSON.parse(raw));
              if (ack && ack.id === slotReqId && typeof ack.result === "number") {
                slotSubId = ack.result;
                slotReqId = null;
              }
            } catch {
              // Ignore malformed ack.
            }
          }
          return;
        }
        setLiveSlot((prev) => Math.max(prev, slotFrame.slot));
      },
      onClose: () => {
        if (cancelled) return;
        activeTransport = null;
        setWsConnected(false);
        slotSubId = null;
        slotReqId = null;
      },
    });

    return () => {
      cancelled = true;
      if (slotSubId !== null && activeTransport && activeTransport.readyState === 1) {
        try {
          activeTransport.send(
            JSON.stringify({
              jsonrpc: "2.0",
              id: activeTransport.nextId(),
              method: "slotUnsubscribe",
              params: [slotSubId],
            }),
          );
        } catch {
          // Ignore send failures during unmount.
        }
        slotSubId = null;
      }
      activeTransport = null;
      detach();
      unsubState();
    };
  }, []);

  // 2. Poll `https://rpc.bloodclient.app/v1/shreds` strictly for real ShredStream entries & counters.
  useEffect(() => {
    let stopped = false;
    let inFlight = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let lastLivePollAt = 0;

    const fetchJson = async (url: string, timeoutMs = 3_500): Promise<unknown | null> => {
      try {
        const res = await fetch(url, {
          cache: "no-store",
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!res.ok) return null;
        return await res.json();
      } catch {
        return null;
      }
    };

    const poll = async () => {
      if (stopped || inFlight || document.hidden) return;
      inFlight = true;
      try {
        const shredsRaw = await fetchJson(SHREDSTREAM_TELEMETRY_URL, 3_000);
        const parsedShreds = parseShredsTelemetry(shredsRaw);

        if (!stopped && parsedShreds) {
          setTelemetry(parsedShreds);
          if (parsedShreds.slot > 0) {
            setLiveSlot((prev) => Math.max(prev, parsedShreds.slot));
          }
          if (parsedShreds.entries.length > 0) {
            setFeedMode("shreds");
            mergeEntries(parsedShreds.entries);
          } else {
            setFeedMode("awaiting");
          }
        } else if (!stopped) {
          setFeedMode("awaiting");
        }

        // Optionally refresh chain head slot from `/api/live` without fabricating any shred rows.
        const now = Date.now();
        if (!stopped && now - lastLivePollAt >= LIVE_SLOT_POLL_MS) {
          lastLivePollAt = now;
          const liveRaw = await fetchJson("/api/live", 3_000);
          const liveRec = asObj(liveRaw);
          if (!stopped && liveRec) {
            const s = asNonNegInt(liveRec.slot);
            const n = asNonNegInt(liveRec.nodes);
            const r = asNonNegNum(liveRec.rtt);
            if (s !== null && s > 0) setLiveSlot((prev) => Math.max(prev, s));
            if (n !== null && n > 0) setLiveNodes(n);
            if (r !== null && r > 0) setLiveRttMs(round1(r));
          }
        }
      } finally {
        inFlight = false;
        if (!stopped && !document.hidden) {
          timer = setTimeout(poll, SHREDS_POLL_MS);
        }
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
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [mergeEntries]);

  const filterResult = useMemo(
    () => buildProgramFilterHeader(selectedPrograms),
    [selectedPrograms],
  );
  const liveBandwidth = useMemo(
    () =>
      computeLiveBandwidthSavings(
        telemetry?.filteredBytes ?? null,
        telemetry?.totalBytes ?? null,
      ),
    [telemetry?.filteredBytes, telemetry?.totalBytes],
  );
  const snippets = useMemo(
    () => buildMigrationSnippets(selectedPrograms),
    [selectedPrograms],
  );

  const toggleProgram = (id: string) => {
    setSelectedPrograms((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
    );
  };

  const handleCopyHeader = async () => {
    const text =
      filterResult.count > 0
        ? `${filterResult.headerName}: ${filterResult.headerValue}`
        : `${filterResult.headerName}:`;
    if (!(await toClipboard(text))) return;
    setCopiedHeader(true);
    clearTimeout(copyHeaderTimerRef.current);
    copyHeaderTimerRef.current = setTimeout(() => setCopiedHeader(false), 1500);
  };

  const handleCopySnippet = async () => {
    if (!(await toClipboard(snippets[langTab]))) return;
    setCopiedSnippet(true);
    clearTimeout(copySnippetTimerRef.current);
    copySnippetTimerRef.current = setTimeout(() => setCopiedSnippet(false), 1500);
  };

  const maxRowLeadMs = useMemo(() => {
    let peak = 1;
    for (const row of entries) {
      if (row.arrivalLeadMs !== null && row.arrivalLeadMs > peak) {
        peak = row.arrivalLeadMs;
      }
    }
    return peak;
  }, [entries]);

  const medianFecLatencyUs = useMemo(() => {
    const vals = entries
      .map((e) => e.fecLatencyUs)
      .filter((v): v is number => v !== null && v > 0)
      .sort((a, b) => a - b);
    if (vals.length === 0) return null;
    const mid = Math.floor(vals.length / 2);
    return vals.length % 2 === 1 ? vals[mid] : Math.round((vals[mid - 1] + vals[mid]) / 2);
  }, [entries]);

  const activeSlot = Math.max(liveSlot, telemetry?.slot ?? 0);

  const kpiItems = useMemo(() => {
    const rsSub =
      telemetry?.rsFecRecoveredTotal !== null && telemetry?.rsFecRecoveredTotal !== undefined
        ? `${compactCount(telemetry.rsFecRecoveredTotal)} recovered${
            telemetry.recoveryRatePct !== null ? ` · ${telemetry.recoveryRatePct}% ratio` : ""
          }`
        : "32 data + 32 coding · /dev/shm ring";

    const headSub =
      feedMode === "shreds"
        ? `Live /v1/shreds${telemetry?.setsPerSec ? ` · ${telemetry.setsPerSec} sets/s` : ""}`
        : wsConnected
          ? `WS slotSubscribe${liveNodes > 0 ? ` · ${count(liveNodes)} peers` : ""}`
          : liveNodes > 0
            ? `/api/live · ${count(liveNodes)} peers`
            : "Waiting for /v1/shreds";

    const leadValue =
      telemetry?.medianLeadMs !== null && telemetry?.medianLeadMs !== undefined
        ? `+${telemetry.medianLeadMs} ms`
        : medianFecLatencyUs !== null
          ? `${medianFecLatencyUs} us FEC`
          : liveRttMs !== null
            ? `${liveRttMs} ms RTT`
            : "—";

    const leadSub =
      telemetry?.medianLeadMs !== null && telemetry?.medianLeadMs !== undefined
        ? `${
            telemetry.subscribers !== null ? `${count(telemetry.subscribers)} gRPC streams · ` : ""
          }vs standard RPC`
        : medianFecLatencyUs !== null
          ? `Live batch median · ${telemetry?.subscribers ?? 0} gRPC streams`
          : "Awaiting live /v1/shreds timing";

    return [
      {
        label: "ShredStream Endpoint",
        value: SHREDSTREAM_GRPC_HOST,
        sub: "TLS 1.3 h2c · Jito drop-in",
        tone: "text-bone",
      },
      {
        label: "RS-FEC Decoder",
        value: SHREDSTREAM_RS_FEC_MODE,
        sub: rsSub,
        tone: "text-accent",
      },
      {
        label: "Live Chain Head",
        value: activeSlot > 0 ? `#${count(activeSlot)}` : "—",
        sub: headSub,
        tone: activeSlot > 0 ? "text-bone" : "text-white/60",
      },
      {
        label: "Live Stream Timing",
        value: leadValue,
        sub: leadSub,
        tone: leadValue !== "—" ? "text-up" : "text-white/60",
      },
    ];
  }, [activeSlot, feedMode, liveNodes, liveRttMs, medianFecLatencyUs, telemetry, wsConnected]);

  const streamHeaderRight = useMemo(() => {
    const modeLabel =
      feedMode === "shreds"
        ? "Live · /v1/shreds"
        : feedMode === "awaiting"
          ? "Awaiting live FEC batches · /v1/shreds"
          : "Connecting…";
    const modeTone =
      feedMode === "shreds"
        ? "text-up"
        : feedMode === "awaiting"
          ? "text-[#fbbf24]"
          : "text-white/60";

    return (
      <div className="flex flex-wrap items-center gap-2.5 font-mono text-[12px] tabular-nums">
        <span className={`font-semibold ${modeTone}`}>{modeLabel}</span>
        <button
          type="button"
          onClick={() => setPaused((prev) => !prev)}
          className="inline-flex h-7 items-center gap-1.5 rounded-[7px] border border-white/12 bg-ink px-2.5 text-[12px] font-medium text-white/85 transition-colors hover:border-white/25 hover:text-white"
        >
          {paused ? (
            <Play size={11} weight="fill" aria-hidden />
          ) : (
            <Pause size={11} weight="fill" aria-hidden />
          )}
          <span>{paused ? "Resume" : "Pause"}</span>
        </button>
        <button
          type="button"
          onClick={() => setEntries([])}
          aria-label="Clear entry stream"
          title="Clear entry stream"
          className="inline-grid size-7 place-items-center rounded-[7px] border border-white/12 bg-ink text-white/60 transition-colors hover:border-white/25 hover:text-white"
        >
          <Trash size={12} weight="bold" aria-hidden />
        </button>
      </div>
    );
  }, [feedMode, paused]);

  return (
    <div className="min-w-0 space-y-5 pb-10">
      <Banner
        title="Blood ShredStream"
        lead="Drop-in post-Jito-sunset ShredStream proxy. Mid-slot GF(2^8) 32+32 RS-FEC entries over gRPC with server-side program filtering."
        art={SHREDS_HERO_ART}
      />

      {/* 1. 2-Column Endpoint & Protocol Strip */}
      <section
        aria-label="Blood ShredStream gRPC endpoints"
        className="grid grid-cols-1 gap-px overflow-hidden rounded-[12px] border border-white/10 bg-white/10 md:grid-cols-2"
      >
        <div className="flex min-w-0 flex-col justify-between gap-2 bg-panel px-4 py-3.5">
          <div className="flex min-w-0 items-center justify-between gap-2 text-[12px]">
            <span className="shrink-0 font-medium text-white/65">ShredStream Endpoint</span>
            <span className="truncate font-mono text-[12px] text-up">
              Drop-in · TLS 1.3 · 0 External RPC
            </span>
          </div>
          <div className="flex min-w-0 items-center justify-between gap-2.5">
            <code className="min-w-0 flex-1 overflow-x-auto whitespace-nowrap font-mono text-[12.5px] font-semibold text-bone [scrollbar-width:none] sm:truncate sm:text-[14px]">
              {SHREDSTREAM_ENDPOINT}
            </code>
            <CopyHashButton
              value={SHREDSTREAM_ENDPOINT}
              label="Copy"
              compactMobile
              className="shrink-0"
            />
          </div>
        </div>

        <div className="flex min-w-0 flex-col justify-between gap-2 bg-panel px-4 py-3.5">
          <div className="flex items-center justify-between gap-2 text-[12px]">
            <span className="font-medium text-white/65">gRPC Service &amp; Method</span>
            <Link
              href="/race"
              className="inline-flex shrink-0 items-center gap-1 font-mono text-[12px] text-accent transition-colors hover:text-white"
            >
              <span>Live WS Race</span>
              <ArrowUpRight size={12} weight="bold" aria-hidden />
            </Link>
          </div>
          <div className="flex min-w-0 items-center justify-between gap-2.5">
            <code className="min-w-0 flex-1 overflow-x-auto whitespace-nowrap font-mono text-[12px] font-semibold text-bone [scrollbar-width:none] sm:truncate sm:text-[13.5px]">
              {SHREDSTREAM_METHOD}
            </code>
            <CopyHashButton
              value={SHREDSTREAM_METHOD}
              label="Copy"
              compactMobile
              className="shrink-0"
            />
          </div>
        </div>
      </section>

      {/* 2. Open Full-Width 4-Column Hairline Telemetry Strip (Bare Typography, Zero Pills) */}
      <dl
        aria-label="Live ShredStream telemetry"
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
              className={`mt-1 truncate font-mono text-[17px] font-bold leading-tight tabular-nums sm:text-[19px] ${item.tone}`}
            >
              {item.value}
            </dd>
            <p className="mt-0.5 truncate font-mono text-[12px] leading-snug text-white/60">
              {item.sub}
            </p>
          </div>
        ))}
      </dl>

      {/* 3. Live Entry Stream Table (Strictly Live /v1/shreds Batches) */}
      <ExplorerSection title="Live Entry Stream" right={streamHeaderRight} className="min-w-0">
        <div className="hidden border-b border-white/10 bg-white/[0.02] px-4 py-2 font-mono text-[12px] font-medium text-white/60 sm:grid sm:grid-cols-[128px_86px_150px_116px_86px_minmax(0,1fr)] sm:items-center sm:gap-3">
          <span>Slot</span>
          <span>FEC Set</span>
          <span>RS-FEC</span>
          <span className="text-right">Entries Bytes</span>
          <span className="text-right">Tx Count</span>
          <span className="text-right">Lead / FEC Latency</span>
        </div>

        {entries.length > 0 ? (
          <ul className="divide-y divide-white/[0.07]">
            {entries.slice(0, MAX_TABLE_ROWS).map((row, idx) => {
              const fecStatusText = row.rsFecRecovered
                ? row.recoveredShreds !== null
                  ? `Recovered (+${row.recoveredShreds})`
                  : "RS-FEC Recovered"
                : "Clean 32/32";
              const fecStatusTone = row.rsFecRecovered ? "text-[#fbbf24]" : "text-up";
              const leadPct = leadBarPct(row.arrivalLeadMs, maxRowLeadMs);
              const timingLabel =
                row.arrivalLeadMs !== null
                  ? `${row.arrivalLeadMs >= 0 ? "+" : ""}${row.arrivalLeadMs.toFixed(1)} ms`
                  : row.fecLatencyUs !== null
                    ? `${row.fecLatencyUs} us`
                    : "—";

              return (
                <li
                  key={row.id}
                  className={`px-4 py-2.5 font-mono text-[12px] tabular-nums transition-colors hover:bg-blood/[0.05] sm:grid sm:grid-cols-[128px_86px_150px_116px_86px_minmax(0,1fr)] sm:items-center sm:gap-3 sm:py-2 ${
                    idx === 0 ? "border-l-2 border-l-blood bg-blood/[0.045] pl-[14px]" : ""
                  }`}
                >
                  {/* Slot + Mobile Timing */}
                  <div className="flex items-baseline justify-between gap-2 sm:block">
                    <Link
                      href={`/explorer/block/${row.slot}`}
                      className="font-semibold text-bone transition-colors hover:text-accent"
                    >
                      #{count(row.slot)}
                    </Link>
                    <span className="font-semibold text-up sm:hidden">{timingLabel}</span>
                  </div>

                  {/* FEC Set */}
                  <div className="mt-1 flex items-center justify-between gap-2 text-[12px] sm:mt-0 sm:block">
                    <span className="text-white/75">
                      <span className="text-white/45 sm:hidden">FEC </span>#{row.fecSet}
                    </span>
                    <span className={`font-semibold sm:hidden ${fecStatusTone}`}>
                      {fecStatusText}
                    </span>
                  </div>

                  {/* Desktop RS-FEC */}
                  <span className={`hidden font-semibold sm:block ${fecStatusTone}`}>
                    {fecStatusText}
                  </span>

                  {/* Entries Bytes */}
                  <div className="mt-1 flex items-center justify-between gap-2 text-[12px] text-white/75 sm:mt-0 sm:block sm:text-right">
                    <span className="text-white/50 sm:hidden">
                      {formatEntryBytes(row.entriesBytes)}
                    </span>
                    <span className="hidden sm:inline">{formatEntryBytes(row.entriesBytes)}</span>
                    <span className="text-white/70 sm:hidden">
                      {row.txCount > 0 ? `${count(row.txCount)} txs` : "—"}
                    </span>
                  </div>

                  {/* Desktop Tx Count */}
                  <span className="hidden text-right text-bone sm:block">
                    {row.txCount > 0 ? count(row.txCount) : "—"}
                  </span>

                  {/* Desktop Arrival Lead / Live FEC Latency */}
                  <div className="hidden items-center justify-end gap-2.5 sm:flex">
                    {leadPct > 0 && (
                      <div className="h-[4px] w-full max-w-[140px] overflow-hidden rounded-[2px] bg-white/[0.06]">
                        <div
                          style={{ width: `${leadPct}%` }}
                          className={`h-full rounded-[2px] transition-[width] duration-200 ${
                            row.rsFecRecovered ? "bg-[#fbbf24]/80" : "bg-up/80"
                          }`}
                        />
                      </div>
                    )}
                    <span className="w-[84px] shrink-0 text-right font-semibold text-up">
                      {timingLabel}
                    </span>
                  </div>
                </li>
              );
            })}
          </ul>
        ) : (
          <div className="px-4 py-10 text-center font-mono text-[12.5px] text-white/55">
            Waiting for live GF(2^8) 32+32 FEC entry batches from {SHREDSTREAM_TELEMETRY_URL}…
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 border-t border-white/10 bg-white/[0.02] px-4 py-2 font-mono text-[12px] text-white/55">
          <span>Telemetry source: GET {SHREDSTREAM_TELEMETRY_URL}</span>
          <span>
            {telemetry?.totalBytes && telemetry.totalBytes > 0
              ? `Observed bytes: ${formatEntryBytes(telemetry.totalBytes)}`
              : "Strictly live /v1/shreds entries (zero synthetic rows)"}
          </span>
        </div>
      </ExplorerSection>

      {/* 4. 1-Click Jito Migration Panel + Interactive x-blood-program-filter Builder */}
      <div className="grid grid-cols-1 items-start gap-5 lg:grid-cols-[minmax(0,1.15fr)_minmax(0,0.85fr)] [&>*]:min-w-0">
        {/* Left: 1-Click Jito Migration Panel */}
        <ExplorerSection
          title="1-Click Jito Migration"
          right={
            <button
              type="button"
              onClick={() => void handleCopySnippet()}
              className={`inline-flex h-7 items-center gap-1.5 rounded-[7px] border border-white/12 bg-white/[0.02] px-2.5 text-[12px] font-medium transition-colors hover:border-white/25 ${
                copiedSnippet ? "border-up/40 text-up" : "text-white/75 hover:text-white"
              }`}
            >
              {copiedSnippet ? (
                <Check size={12} weight="bold" aria-hidden />
              ) : (
                <Copy size={12} weight="bold" aria-hidden />
              )}
              <span>{copiedSnippet ? "Copied Code" : "Copy Snippet"}</span>
            </button>
          }
          className="min-w-0"
        >
          {/* Exact 1-Line Endpoint Diff */}
          <div className="border-b border-white/10 bg-[#080809] px-4 py-3 font-mono text-[12px] leading-[1.6]">
            <div className="mb-1.5 flex items-center justify-between gap-2 text-[12px] text-white/55">
              <span>1-line endpoint diff (jito-labs/shredstream-proxy → Blood ShredStream)</span>
              <span>Zero proto changes</span>
            </div>
            <div className="overflow-x-auto [scrollbar-width:none]">
              <p className="whitespace-nowrap bg-down/[0.09] px-2.5 py-1 text-down/90">
                <span className="mr-2 select-none font-bold">-</span>
                {JITO_DEPRECATED_ENDPOINT}
              </p>
              <p className="mt-0.5 whitespace-nowrap bg-up/[0.09] px-2.5 py-1 font-semibold text-up">
                <span className="mr-2 select-none font-bold">+</span>
                {SHREDSTREAM_ENDPOINT}
              </p>
            </div>
          </div>

          {/* Client Language Tabs */}
          <div
            role="tablist"
            aria-label="Jito migration client language"
            className="flex flex-wrap gap-1.5 border-b border-white/10 bg-white/[0.015] px-4 py-2.5"
          >
            {LANG_TABS.map((tab) => {
              const active = langTab === tab.key;
              return (
                <button
                  key={tab.key}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => setLangTab(tab.key)}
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

          {/* Live-Updated Code Block */}
          <div className="max-w-full overflow-x-auto bg-[#080809] p-4">
            <pre className="w-max min-w-full font-mono text-[12px] leading-[1.6] text-white/90">
              <code>{snippets[langTab]}</code>
            </pre>
          </div>
        </ExplorerSection>

        {/* Right: Interactive x-blood-program-filter Builder */}
        <ExplorerSection
          title="x-blood-program-filter Builder"
          right={
            <span className="font-mono text-[12px] tabular-nums text-white/65">
              {filterResult.count === 0
                ? "Unfiltered"
                : `${filterResult.count} / ${SHRED_PROGRAMS.length} active`}
            </span>
          }
          className="min-w-0"
        >
          {/* Quick Preset Controls */}
          <div className="flex flex-wrap items-center gap-1.5 border-b border-white/10 bg-white/[0.015] px-4 py-2.5">
            <button
              type="button"
              onClick={() => setSelectedPrograms([...TRADING_CORE_IDS])}
              className="h-7 rounded-[7px] border border-white/12 bg-ink px-2.5 font-mono text-[12px] font-medium text-white/80 transition-colors hover:border-white/25 hover:text-white"
            >
              Trading Core
            </button>
            <button
              type="button"
              onClick={() => setSelectedPrograms(SHRED_PROGRAMS.map((p) => p.id))}
              className="h-7 rounded-[7px] border border-white/12 bg-ink px-2.5 font-mono text-[12px] font-medium text-white/80 transition-colors hover:border-white/25 hover:text-white"
            >
              All 6 DEXes
            </button>
            <button
              type="button"
              onClick={() => setSelectedPrograms([])}
              className="h-7 rounded-[7px] border border-white/12 bg-ink px-2.5 font-mono text-[12px] font-medium text-white/65 transition-colors hover:border-white/25 hover:text-white"
            >
              Clear (Full Stream)
            </button>
          </div>

          {/* Program Checkboxes */}
          <ul className="divide-y divide-white/[0.07]">
            {SHRED_PROGRAMS.map((prog) => {
              const checked = selectedPrograms.includes(prog.id);
              return (
                <li key={prog.id}>
                  <label className="flex cursor-pointer items-center justify-between gap-3 px-4 py-2.5 transition-colors hover:bg-white/[0.025]">
                    <span className="flex min-w-0 items-center gap-3">
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleProgram(prog.id)}
                        className="sr-only"
                      />
                      <span
                        aria-hidden
                        className={`grid size-4 shrink-0 place-items-center rounded-[4px] border transition-colors ${
                          checked
                            ? "border-accent bg-blood text-white"
                            : "border-white/25 bg-ink text-transparent"
                        }`}
                      >
                        <Check size={11} weight="bold" />
                      </span>
                      <span className="min-w-0">
                        <span className="flex items-baseline gap-2">
                          <span className="text-[13px] font-semibold text-bone">
                            {prog.name}
                          </span>
                          <span className="font-mono text-[12px] text-white/50">
                            {prog.category}
                          </span>
                        </span>
                        <span className="block truncate font-mono text-[12px] text-white/55">
                          {prog.programId}
                        </span>
                      </span>
                    </span>
                    <span className="shrink-0 font-mono text-[12px] text-white/55">
                      {checked ? "Included" : "Excluded"}
                    </span>
                  </label>
                </li>
              );
            })}
          </ul>

          {/* Live Bandwidth Savings Readout (Computed Strictly From Live API Byte Counters) */}
          <div className="border-t border-white/10 bg-white/[0.015] px-4 py-3">
            <div className="flex items-baseline justify-between gap-2 font-mono tabular-nums">
              <span className="text-[12px] text-white/65">Live Filter Savings</span>
              <span
                className={`text-[15px] font-bold ${
                  liveBandwidth.available && liveBandwidth.savedPct !== null
                    ? "text-up"
                    : "text-white/60"
                }`}
              >
                {liveBandwidth.available && liveBandwidth.savedPct !== null
                  ? `${liveBandwidth.savedPct.toFixed(1)}%`
                  : "—"}
              </span>
            </div>

            {liveBandwidth.available && liveBandwidth.keptPct !== null && (
              <div className="mt-2 h-[6px] w-full overflow-hidden rounded-[2px] bg-white/[0.08]">
                <div
                  style={{ width: `${liveBandwidth.keptPct}%` }}
                  className="h-full rounded-[2px] bg-blood transition-[width] duration-200"
                />
              </div>
            )}

            <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2 font-mono text-[12px] tabular-nums text-white/55">
              {liveBandwidth.available ? (
                <>
                  <span>
                    Matched:{" "}
                    <strong className="text-bone">
                      {formatEntryBytes(liveBandwidth.filteredBytes)}
                    </strong>
                  </span>
                  <span>
                    Total:{" "}
                    <strong className="text-bone">
                      {formatEntryBytes(liveBandwidth.totalBytes)}
                    </strong>
                  </span>
                </>
              ) : (
                <span>
                  {telemetry?.totalBytes && telemetry.totalBytes > 0
                    ? `Live total stream: ${formatEntryBytes(telemetry.totalBytes)} · Per-filter ratio unavailable`
                    : "Requires live filtered and total byte counters from /v1/shreds."}
                </span>
              )}
            </div>
          </div>

          {/* Copy-Paste gRPC Metadata Header */}
          <div className="border-t border-white/10 bg-[#080809] px-4 py-3">
            <div className="mb-1.5 flex items-center justify-between gap-2">
              <span className="font-mono text-[12px] font-semibold text-accent">
                {PROGRAM_FILTER_HEADER}
              </span>
              <button
                type="button"
                onClick={() => void handleCopyHeader()}
                className={`inline-flex h-7 items-center gap-1.5 rounded-[7px] border border-white/12 bg-white/[0.02] px-2.5 font-mono text-[12px] font-medium transition-colors hover:border-white/25 ${
                  copiedHeader ? "border-up/40 text-up" : "text-white/75 hover:text-white"
                }`}
              >
                {copiedHeader ? (
                  <Check size={12} weight="bold" aria-hidden />
                ) : (
                  <Copy size={12} weight="bold" aria-hidden />
                )}
                <span>{copiedHeader ? "Copied Header" : "Copy Header"}</span>
              </button>
            </div>
            <div className="max-h-[84px] overflow-auto rounded-[8px] border border-white/10 bg-ink px-3 py-2 font-mono text-[12px] leading-[1.5] text-white/85 break-all">
              {filterResult.count > 0
                ? `${filterResult.headerName}: ${filterResult.headerValue}`
                : "No filter header — streaming 100% of mainnet entries"}
            </div>
          </div>
        </ExplorerSection>
      </div>
    </div>
  );
}
