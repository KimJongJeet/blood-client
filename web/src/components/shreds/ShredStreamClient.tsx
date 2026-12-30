"use client";

import NumberFlow from "@number-flow/react";
import { Check, Copy } from "@phosphor-icons/react";
import { useEffect, useRef, useState } from "react";
import { Figures } from "@/components/Figures";
import { VenueMark } from "@/components/icons/BrandIcons";
import { TerminalGlyph } from "@/components/icons/TerminalIcons";
import { Panorama } from "@/components/Panorama";
import { Falling } from "@/components/shreds/Falling";
import { ARRIVALS_URL, Echo, pace, readArrivals } from "@/lib/arrivals";
import { toClipboard } from "@/lib/clipboard";
import { atNode } from "@/lib/door";
import { Downpour } from "@/lib/downpour";
import { ORIGIN } from "@/lib/trade-origin";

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
  totalEntries: number | null;
  entries: ShredFecEntry[];
}

/** The counters of the stream at one moment. */
export interface StreamMark {
  atMs: number;
  entries: number;
  transactions: number;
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
    totalEntries: asNonNegInt(obj.totalEntries ?? obj.total_entries),
    entries,
  };
}

/** Adds a look at the counters to the last ones. Counters that fell belong to a stream that started anew. */
export function withMark(marks: readonly StreamMark[], next: StreamMark, kept = 6): StreamMark[] {
  const last = marks[marks.length - 1];
  const goesOn = last && next.atMs > last.atMs && next.entries >= last.entries && next.transactions >= last.transactions;
  return [...(goesOn ? marks : []), next].slice(-kept);
}

/** What flows per second between the first and the last look; null before there is a second one. */
export function streamRates(marks: readonly StreamMark[]): { entries: number; transactions: number } | null {
  if (marks.length < 2) return null;
  const [first, last] = [marks[0], marks[marks.length - 1]];
  const seconds = (last.atMs - first.atMs) / 1000;
  return {
    entries: Math.round((last.entries - first.entries) / seconds),
    transactions: Math.round((last.transactions - first.transactions) / seconds),
  };
}

export function formatLatency(us: number): string {
  return us >= 1_000 ? `${(us / 1_000).toFixed(1)} ms` : `${us} us`;
}

export function formatEntryBytes(bytes: number | null): string {
  if (bytes === null || !Number.isFinite(bytes) || bytes <= 0) return "—";
  if (bytes >= 1_000_000_000) return `${(bytes / 1_000_000_000).toFixed(2)} GB`;
  if (bytes >= 1_000_000) return `${(bytes / 1_000_000).toFixed(2)} MB`;
  if (bytes >= 1_000) return `${(bytes / 1_000).toFixed(1)} KB`;
  return `${Math.round(bytes)} B`;
}

// --- PURE_TESTABLE_END ---

const POLL_MS = 1_100;
/** Seconds between a shred that comes in and its drop, so that no answer is late for its rain. */
const BEHIND = 2.4;

/** The pieces of every block as our node gets them: a rain to catch, and the address where a program catches it. */
export function ShredStreamClient() {
  const [rain] = useState(() => new Downpour());
  const [seen, setSeen] = useState<{ pace: number | null; took: number | null }>({ pace: null, took: null });
  const [caught, setCaught] = useState(0);

  useEffect(() => {
    const echo = new Echo(BEHIND);
    const poll = async () => {
      if (document.hidden) return;
      const answer = await fetch(atNode(ARRIVALS_URL), { cache: "no-store", signal: AbortSignal.timeout(3_000) }).then((r) => (r.ok ? r.json() : null), () => null);
      const arrivals = readArrivals(answer);
      if (!arrivals.length) return;
      echo.hear(arrivals, performance.now() / 1000);
      rain.hear(arrivals, echo);
      const last = arrivals.findLast(({ whole, first }) => whole !== null && first !== null);
      setSeen((had) => ({ pace: pace(arrivals) ?? had.pace, took: last ? Math.round((last.whole! - last.first!) * 1000) : had.took }));
    };
    void poll();
    const asks = setInterval(() => void poll(), POLL_MS);
    const counts = setInterval(() => setCaught(rain.caught), 400);
    return () => {
      clearInterval(asks);
      clearInterval(counts);
    };
  }, [rain]);

  const hold = (event: React.PointerEvent<HTMLElement>) => {
    const { left, width } = event.currentTarget.getBoundingClientRect();
    rain.hold((event.clientX - left) / width);
  };

  return (
    <>
      <div onPointerMove={hold} onPointerDown={hold} className="touch-pan-y">
        <Panorama title="Shreds" lead="Catch the blocks while they still fall." show={rain}>
          <Address />
        </Panorama>
      </div>
      <Figures
        items={[
          [seen.pace ? <NumberFlow key="pace" value={seen.pace} locales="en-US" /> : "…", "shreds a second"],
          [seen.took ? <NumberFlow key="took" value={seen.took} suffix=" ms" locales="en-US" /> : "…", "for the last block"],
          [<NumberFlow key="caught" value={caught} locales="en-US" />, "in your glass"],
        ]}
      />
      <div className="mt-5 grid grid-cols-[minmax(0,1fr)] gap-5 lg:grid-cols-[minmax(0,1.42fr)_minmax(0,1fr)]">
        <Connect />
        <Falling rain={rain} />
      </div>
    </>
  );
}

function useCopied(): [done: boolean, copy: (text: string) => void] {
  const [done, setDone] = useState(false);
  const back = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(back.current), []);
  return [done, (text) => void toClipboard(text).then((worked) => {
    if (!worked) return;
    setDone(true);
    clearTimeout(back.current);
    back.current = setTimeout(() => setDone(false), 1_600);
  })];
}

function Address() {
  const [done, copy] = useCopied();
  return (
    <div className="flex h-[58px] w-[min(385px,100vw-76px)] items-center gap-2 rounded-[13px] border border-white/25 bg-black/80 pl-4 pr-1.5">
      <span className="min-w-0 flex-1 truncate text-[16px] font-semibold sm:text-[19px]">{SHREDSTREAM_GRPC_HOST}</span>
      <button type="button" onClick={() => copy(SHREDSTREAM_GRPC_HOST)} aria-label="Copy the address" className="flex h-[46px] min-w-[46px] items-center justify-center gap-2 rounded-[10px] bg-blood text-base font-[650] text-white sm:px-4">
        {done ? <Check size={18} weight="bold" /> : <Copy size={18} weight="bold" />} <span className="max-sm:hidden">{done ? "Copied" : "Copy"}</span>
      </button>
    </div>
  );
}

const LANGUAGES: [MigrationLang, string][] = [["rust", "Rust"], ["typescript", "TypeScript"], ["grpcurl", "grpcurl"]];

/** The code that a program connects with, for all of the stream or only for some programs. */
function Connect() {
  const [only, setOnly] = useState<string[]>([]);
  const [language, setLanguage] = useState<MigrationLang>("rust");
  const [done, copy] = useCopied();
  const code = buildMigrationSnippets(only)[language];
  const big = (on: boolean) => `flex h-[50px] items-center gap-2.5 rounded-[13px] px-4 text-[17px] font-semibold transition-colors ${on ? "bg-bone text-[#a90f1b]" : "bg-white/8 text-white hover:bg-white/14"}`;
  return (
    <section className="card p-5 sm:p-8">
      <h2 className="font-display text-[28px] leading-[1.13]">Connect</h2>
      <div className="mt-5 flex flex-wrap gap-2.5">
        <button type="button" aria-pressed={!only.length} onClick={() => setOnly([])} className={big(!only.length)}>Everything</button>
        {SHRED_PROGRAMS.map(({ id, shortLabel }) => {
          const on = only.includes(id);
          return (
            <button key={id} type="button" aria-pressed={on} onClick={() => setOnly(on ? only.filter((one) => one !== id) : [...only, id])} className={big(on)}>
              {id === "jupiter" ? <TerminalGlyph code={ORIGIN.JUPITER} size={22} /> : <VenueMark venue={shortLabel} size={22} />} {shortLabel}
            </button>
          );
        })}
      </div>
      <div className="mt-5 flex items-center justify-between gap-4">
        <div className="flex gap-5">
          {LANGUAGES.map(([key, name]) => (
            <button key={key} type="button" aria-pressed={language === key} onClick={() => setLanguage(key)} className={`h-11 text-[18px] font-semibold ${language === key ? "text-white" : "text-white/50 hover:text-white"}`}>{name}</button>
          ))}
        </div>
        <button type="button" onClick={() => copy(code)} className="h-11 text-[17px] font-semibold text-accent hover:text-white">{done ? "Copied" : "Copy"}</button>
      </div>
      <pre className="mt-2 overflow-x-auto rounded-[13px] bg-black p-5 font-mono text-[15px] leading-[1.7] text-[#ffdac8]">{code}</pre>
    </section>
  );
}
