"use client";

import {
  ArrowClockwise,
  ArrowUpRight,
  Check,
  Copy,
  DownloadSimple,
  Play,
  Stop,
  Trash,
} from "@phosphor-icons/react";
import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Banner } from "@/components/Banner";
import { ExplorerSection } from "@/components/explorer/ExplorerParts";
import { toClipboard } from "@/lib/clipboard";
import { atNode } from "@/lib/door";
import { count, short } from "@/lib/format";

// --- PURE_TESTABLE_BEGIN ---

export const BLOOD_WS_ENDPOINT =
  (typeof process !== "undefined" && process.env.NEXT_PUBLIC_WS_URL?.trim()) ||
  "wss://rpc.bloodclient.app/ws";

export const RACE_PROOF_WIDTH = 1200;
export const RACE_PROOF_HEIGHT = 675;
export const RACE_PROOF_SCALE = 2;
export const RACE_PROOF_FILENAME = "blood-ws-race-proof.png";

export type RaceCompetitorPreset = "publicnode" | "solana" | "custom";
export type RaceFilterKey = "pump" | "pumpswap" | "raydium" | "jupiter" | "all";
export type RaceSide = "blood" | "competitor";
export type BloodArrivalChannel = "logs" | "spec" | "block";

export const RACE_COMPETITOR_PRESETS = {
  publicnode: {
    label: "PublicNode WSS",
    shortLabel: "PublicNode",
    url: "wss://solana-rpc.publicnode.com",
  },
  solana: {
    label: "Solana Mainnet WSS",
    shortLabel: "Solana Mainnet",
    url: "wss://api.mainnet-beta.solana.com",
  },
} as const;

export interface RaceFilterPreset {
  key: RaceFilterKey;
  label: string;
  programId: string | null;
}

export const RACE_FILTER_PRESETS: readonly RaceFilterPreset[] = [
  {
    key: "pump",
    label: "Pump.fun",
    programId: "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P",
  },
  {
    key: "pumpswap",
    label: "PumpSwap",
    programId: "pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA",
  },
  {
    key: "raydium",
    label: "Raydium AMM",
    programId: "675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8",
  },
  {
    key: "jupiter",
    label: "Jupiter v6",
    programId: "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4",
  },
  {
    key: "all",
    label: "All Mainnet",
    programId: null,
  },
] as const;

export interface RaceMatch {
  signature: string;
  slot: number | null;
  bloodArrivedMs: number;
  competitorArrivedMs: number;
  /** Positive means Blood arrived earlier (`competitorArrivedMs - bloodArrivedMs`). */
  deltaMs: number;
  winner: "blood" | "competitor" | "tie";
  bloodChannel: BloodArrivalChannel;
  matchedAt: number;
}

export interface RaceStats {
  matchedCount: number;
  medianLeadMs: number | null;
  p95LeadMs: number | null;
  p5LeadMs: number | null;
  meanLeadMs: number | null;
  bloodWins: number;
  competitorWins: number;
  ties: number;
  bloodWinRatePct: number | null;
}

export interface ExtractedTxArrival {
  signature: string;
  slot: number | null;
  channel: BloodArrivalChannel;
  failed: boolean;
}

const MAX_WSS_URL_LEN = 260;
const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const SIG_RE = /^[1-9A-HJ-NP-Za-km-z]{32,128}$/;

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function asPlainObj(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function isDisallowedIpv4(host: string): boolean {
  const match = IPV4_RE.exec(host);
  if (!match) return false;
  const octets = [
    Number(match[1]),
    Number(match[2]),
    Number(match[3]),
    Number(match[4]),
  ];
  if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = octets;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a >= 224) return true;
  return false;
}

/**
 * Strips paths, query parameters, embedded tokens, and inline API keys so only a safe
 * bare hostname ever appears in UI headers, copied proofs, or exported PNG cards.
 */
export function redactCompetitorHost(raw: string): string {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed) return "Custom WSS";

  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    try {
      return new URL(trimmed).hostname || "Custom WSS";
    } catch {
      return "Custom WSS";
    }
  }

  if (/^[a-z0-9.-]+\.[a-z]{2,}(?::\d+)?[/?#]/i.test(trimmed)) {
    try {
      return new URL(`wss://${trimmed}`).hostname || "Custom WSS";
    } catch {
      return "Custom WSS";
    }
  }

  const cleaned = trimmed
    .replace(/(?:https?|wss?):\/\/[^\s"'<>)]+/gi, (match) => {
      try {
        return new URL(match).hostname;
      } catch {
        return "Custom WSS";
      }
    })
    .replace(/(api[-_]?key|auth|token|secret|key|password)\s*[:=]\s*[^\s&"'<>)]+/gi, "")
    .replace(/\?[^\s"'<>)]+/g, "")
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  return cleaned || "Custom WSS";
}

/**
 * Validates a user-supplied custom WebSocket URL for the browser-direct competitor rail.
 * Enforces `wss://` TLS, blocks loopback/private/link-local hosts, and rejects embedded credentials.
 */
export function validateCustomWssUrl(
  raw: string,
): { ok: true; url: string } | { ok: false; reason: string } {
  if (typeof raw !== "string") {
    return { ok: false, reason: "Enter a WSS endpoint URL." };
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { ok: false, reason: "Enter a WSS endpoint URL." };
  }
  if (trimmed.length > MAX_WSS_URL_LEN) {
    return {
      ok: false,
      reason: `WSS URL must be ${MAX_WSS_URL_LEN} characters or fewer.`,
    };
  }
  if (/[\u0000-\u001f\u007f\s]/.test(trimmed)) {
    return { ok: false, reason: "WSS URL must not contain whitespace or control characters." };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: "Enter a valid wss:// URL." };
  }

  if (parsed.protocol !== "wss:") {
    return { ok: false, reason: "Only secure wss:// WebSocket URLs are allowed." };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, reason: "URLs with embedded credentials are not allowed." };
  }

  const rawHost = parsed.hostname.toLowerCase();
  if (rawHost.startsWith("[") || rawHost.endsWith("]") || rawHost.includes(":")) {
    return { ok: false, reason: "IPv6 literal hosts are not allowed." };
  }

  const host = rawHost.replace(/\.+$/, "");
  if (!host) {
    return { ok: false, reason: "WSS URL must include a valid hostname." };
  }
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "local" ||
    host.endsWith(".local")
  ) {
    return { ok: false, reason: "Localhost and .local hosts are not allowed." };
  }
  if (isDisallowedIpv4(host)) {
    return {
      ok: false,
      reason: "Private, loopback, and link-local IP addresses are not allowed.",
    };
  }

  return { ok: true, url: parsed.href };
}

const CHANNELS: Readonly<Record<string, BloodArrivalChannel>> = {
  logsNotification: "logs",
  bloodSpecNotification: "spec",
  specNotification: "spec",
  blockNotification: "block",
};

function asList(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/**
 * Every transaction that a frame of either rail names: the one of a `logsNotification`, or all of a
 * `blockNotification` and of the part of a block in a `bloodSpecNotification`.
 */
export function extractWsTxArrivals(rawMessage: string): ExtractedTxArrival[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawMessage);
  } catch {
    return [];
  }

  const msg = asPlainObj(parsed);
  const channel = typeof msg?.method === "string" ? CHANNELS[msg.method] : undefined;
  const result = asPlainObj(asPlainObj(msg?.params)?.result);
  if (!channel || !result) return [];

  const value = asPlainObj(result.value);
  const rawSlot = asPlainObj(result.context)?.slot ?? value?.slot ?? result.slot;
  const slot =
    typeof rawSlot === "number" && Number.isFinite(rawSlot) && rawSlot > 0
      ? Math.floor(rawSlot)
      : null;

  const holder = asPlainObj(value?.block) ?? value ?? result;
  const named: { signature: unknown; err?: unknown }[] = [
    ...asList(holder.signatures).map((signature) => ({ signature })),
    ...[...asList(holder.transactions), ...asList(holder.txs)].map((item) => {
      const tx = asPlainObj(item);
      const signature = tx?.signature ?? asList(asPlainObj(tx?.transaction)?.signatures)[0];
      return { signature, err: tx?.err ?? asPlainObj(tx?.meta)?.err };
    }),
  ];
  if (named.length === 0) named.push({ signature: holder.signature, err: holder.err });

  const arrivals: ExtractedTxArrival[] = [];
  for (const { signature: raw, err } of named) {
    const signature = typeof raw === "string" ? raw.trim() : "";
    if (!SIG_RE.test(signature)) continue;
    arrivals.push({ signature, slot, channel, failed: err !== undefined && err !== null });
  }
  return arrivals;
}

/**
 * What the two rails ask for. Both want the logs. Blood is also asked for the signatures of a block as soon as
 * the node has it, and for those of its parts before that if `early` is wanted.
 */
export function raceRequests(
  programId: string | null,
  early: boolean,
): { blood: string[]; competitor: string[] } {
  const ask = (id: number, method: string, params: unknown[]) =>
    JSON.stringify({ jsonrpc: "2.0", id, method, params });
  const filter = programId ? { mentions: [programId] } : "all";
  const processed = { commitment: "processed" };
  const logs = ask(1, "logsSubscribe", [filter, processed]);
  const blocks = ask(3, "blockSubscribe", [
    programId ? { mentionsAccountOrProgram: programId } : "all",
    {
      commitment: "confirmed",
      encoding: "base64",
      transactionDetails: "signatures",
      showRewards: false,
      maxSupportedTransactionVersion: 1,
    },
  ]);
  const spec = early ? [ask(2, "bloodSpecSubscribe", [filter, processed])] : [];
  return { blood: [logs, ...spec, blocks], competitor: [logs] };
}

/**
 * Linear-interpolated percentile (R-7) over an array of finite signed deltas (ms).
 * Supports positive, zero, and negative lead values cleanly without NaN.
 */
export function computePercentile(
  values: readonly number[],
  percentile: number,
): number | null {
  const valid = values
    .filter((v) => Number.isFinite(v))
    .sort((a, b) => a - b);
  if (valid.length === 0) return null;

  const clampedP = Math.max(0, Math.min(100, percentile));
  if (valid.length === 1) return round1(valid[0]);

  const pos = (clampedP / 100) * (valid.length - 1);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  const frac = pos - lo;
  const raw = valid[lo] + (valid[hi] - valid[lo]) * frac;
  return round1(raw);
}

/**
 * Aggregates honest scoreboard statistics across all signature-matched transactions.
 */
export function computeRaceStats(matches: readonly RaceMatch[]): RaceStats {
  const deltas: number[] = [];
  let bloodWins = 0;
  let competitorWins = 0;
  let ties = 0;
  let sum = 0;

  for (const m of matches) {
    if (!Number.isFinite(m.deltaMs)) continue;
    deltas.push(m.deltaMs);
    sum += m.deltaMs;
    if (m.deltaMs > 0) bloodWins += 1;
    else if (m.deltaMs < 0) competitorWins += 1;
    else ties += 1;
  }

  const matchedCount = deltas.length;
  if (matchedCount === 0) {
    return {
      matchedCount: 0,
      medianLeadMs: null,
      p95LeadMs: null,
      p5LeadMs: null,
      meanLeadMs: null,
      bloodWins: 0,
      competitorWins: 0,
      ties: 0,
      bloodWinRatePct: null,
    };
  }

  return {
    matchedCount,
    medianLeadMs: computePercentile(deltas, 50),
    p95LeadMs: computePercentile(deltas, 95),
    p5LeadMs: computePercentile(deltas, 5),
    meanLeadMs: round1(sum / matchedCount),
    bloodWins,
    competitorWins,
    ties,
    bloodWinRatePct: round1((bloodWins / matchedCount) * 100),
  };
}

interface PendingEntry {
  signature: string;
  slot: number | null;
  bloodArrivedMs: number | null;
  competitorArrivedMs: number | null;
  bloodChannel: BloodArrivalChannel | null;
  firstSeenMs: number;
}

export interface SignatureJoiner {
  record: (
    side: RaceSide,
    signature: string,
    arrivedMs: number,
    slot?: number | null,
    channel?: BloodArrivalChannel,
    nowWallMs?: number,
  ) => RaceMatch | null;
  getCounts: () => {
    bloodSeen: number;
    competitorSeen: number;
    pendingCount: number;
    matchedCount: number;
  };
  reset: () => void;
}

/**
 * Bounded, deterministic client-clock signature joiner for two concurrent WebSocket rails.
 * Computes `deltaMs = competitorArrivedMs - bloodArrivedMs` on first arrival per side.
 */
export function createSignatureJoiner(options?: {
  maxPending?: number;
  maxMatchedMemory?: number;
  ttlMs?: number;
}): SignatureJoiner {
  const maxPending = Math.max(32, options?.maxPending ?? 4_000);
  const maxMatchedMemory = Math.max(64, options?.maxMatchedMemory ?? 4_000);
  const ttlMs = Math.max(2_000, options?.ttlMs ?? 30_000);

  const pending = new Map<string, PendingEntry>();
  const matchedSigs = new Set<string>();
  const seenBlood = new Set<string>();
  const seenCompetitor = new Set<string>();

  let bloodSeen = 0;
  let competitorSeen = 0;
  let matchedCount = 0;

  const pruneBounded = (set: Set<string>, limit: number) => {
    while (set.size > limit) {
      const oldest = set.values().next().value;
      if (oldest === undefined) break;
      set.delete(oldest);
    }
  };

  const prunePending = (nowMs: number) => {
    if (pending.size > maxPending) {
      while (pending.size > maxPending) {
        const oldest = pending.keys().next().value;
        if (oldest === undefined) break;
        pending.delete(oldest);
      }
    }
    for (const [sig, entry] of pending) {
      if (nowMs - entry.firstSeenMs > ttlMs) {
        pending.delete(sig);
      } else {
        break;
      }
    }
  };

  return {
    record(
      side,
      rawSignature,
      arrivedMs,
      slot = null,
      channel = "logs",
      nowWallMs = Date.now(),
    ) {
      const signature = rawSignature.trim();
      if (!signature || !Number.isFinite(arrivedMs)) return null;

      if (side === "blood") {
        if (!seenBlood.has(signature)) {
          seenBlood.add(signature);
          pruneBounded(seenBlood, maxMatchedMemory);
          bloodSeen += 1;
        }
      } else if (!seenCompetitor.has(signature)) {
        seenCompetitor.add(signature);
        pruneBounded(seenCompetitor, maxMatchedMemory);
        competitorSeen += 1;
      }

      if (matchedSigs.has(signature)) return null;

      prunePending(arrivedMs);

      const existing = pending.get(signature);
      if (!existing) {
        pending.set(signature, {
          signature,
          slot: slot !== null && slot > 0 ? Math.floor(slot) : null,
          bloodArrivedMs: side === "blood" ? arrivedMs : null,
          competitorArrivedMs: side === "competitor" ? arrivedMs : null,
          bloodChannel: side === "blood" ? channel : null,
          firstSeenMs: arrivedMs,
        });
        return null;
      }

      if (side === "blood") {
        if (existing.bloodArrivedMs !== null) return null;
        existing.bloodArrivedMs = arrivedMs;
        existing.bloodChannel = channel;
      } else {
        if (existing.competitorArrivedMs !== null) return null;
        existing.competitorArrivedMs = arrivedMs;
      }

      if (existing.slot === null && slot !== null && slot > 0) {
        existing.slot = Math.floor(slot);
      }

      if (existing.bloodArrivedMs === null || existing.competitorArrivedMs === null) {
        return null;
      }

      pending.delete(signature);
      matchedSigs.add(signature);
      pruneBounded(matchedSigs, maxMatchedMemory);
      matchedCount += 1;

      const deltaMs = round1(existing.competitorArrivedMs - existing.bloodArrivedMs);
      const winner = deltaMs > 0 ? "blood" : deltaMs < 0 ? "competitor" : "tie";

      return {
        signature,
        slot: existing.slot,
        bloodArrivedMs: existing.bloodArrivedMs,
        competitorArrivedMs: existing.competitorArrivedMs,
        deltaMs,
        winner,
        bloodChannel: existing.bloodChannel ?? "logs",
        matchedAt: nowWallMs,
      };
    },
    getCounts() {
      return {
        bloodSeen,
        competitorSeen,
        pendingCount: pending.size,
        matchedCount,
      };
    },
    reset() {
      pending.clear();
      matchedSigs.clear();
      seenBlood.clear();
      seenCompetitor.clear();
      bloodSeen = 0;
      competitorSeen = 0;
      matchedCount = 0;
    },
  };
}

export function formatSignedLead(deltaMs: number | null): string {
  if (deltaMs === null || !Number.isFinite(deltaMs)) return "—";
  const rounded = round1(deltaMs);
  if (rounded > 0) return `+${rounded.toFixed(1)} ms`;
  if (rounded < 0) return `${rounded.toFixed(1)} ms`;
  return "0.0 ms";
}

/**
 * Formats a clean, emoji-free, key-redacted text proof report suitable for pasting anywhere.
 */
export function formatRaceProof(
  matches: readonly RaceMatch[],
  competitorLabel: string,
  filterLabel: string,
): string {
  const safeCompetitor = redactCompetitorHost(competitorLabel);
  const stats = computeRaceStats(matches);
  const lines: string[] = [
    `Blood Client Pre-Block Time Machine: Blood Client WebSocket vs ${safeCompetitor}`,
    `Filter: ${filterLabel} | Blood sends signatures, ${safeCompetitor} sends logs (processed) | Client-clock deltaMs = competitor - blood`,
  ];

  if (stats.matchedCount === 0) {
    lines.push("No matched mainnet transactions recorded yet.");
  } else {
    lines.push(
      `Scoreboard: ${stats.matchedCount} matched txs | Median lead: ${formatSignedLead(stats.medianLeadMs)} | p95 lead: ${formatSignedLead(stats.p95LeadMs)} | Blood win rate: ${stats.bloodWinRatePct?.toFixed(1)}% (${stats.bloodWins}W / ${stats.competitorWins}L / ${stats.ties}T)`,
    );
    const sample = matches.slice(0, 6);
    for (const m of sample) {
      const shortSig = `${m.signature.slice(0, 6)}...${m.signature.slice(-6)}`;
      const slotPart = m.slot ? `slot #${m.slot}` : "slot -";
      const winnerPart =
        m.winner === "blood"
          ? `Blood +${m.deltaMs.toFixed(1)}ms`
          : m.winner === "competitor"
            ? `${safeCompetitor} +${Math.abs(m.deltaMs).toFixed(1)}ms`
            : "Tie 0.0ms";
      lines.push(`- ${shortSig} (${slotPart}): ${winnerPart}`);
    }
  }

  lines.push("Note: Blood ingests in EU Amsterdam; deltas vary with active leader geography.");
  lines.push("Live race: https://bloodclient.app/race");
  return lines.join("\n");
}

// --- PURE_TESTABLE_END ---

const RACE_HERO_ART = `
........................
..cccccccccccccccccccc..
..c111111111111111111c..
..c111111dd1111111111c..
..c11111d99d111111111c..
..c1111d8888d11111111c..
..c188888888888881111c..
..c111111111111111111c..
..cbbbbbbbbbbbbbbbbbbc..
..c111111111111111111c..
..c111111111111cc1111c..
..c11111111111c77c111c..
..c1111111111c6666c11c..
..c166666666666666661c..
..bbbbbbbbbbbbbbbbbbbb..
.......c88c..c88c.......
......c8aa8cc8aa8c......
.......c88c..c88c.......
........cc....cc........
........................
........................
........................`;

const PROOF_PALETTE = {
  bg: "#050505",
  panel: "#0d0d0e",
  crimson: "#d3202b",
  accent: "#ff6f68",
  bone: "#f7f4f3",
  up: "#46c988",
  warn: "#fbbf24",
  down: "#f0454f",
  border: "rgba(255, 255, 255, 0.10)",
  divider: "rgba(255, 255, 255, 0.07)",
  track: "rgba(255, 255, 255, 0.07)",
  peerBar: "rgba(247, 244, 243, 0.34)",
  muted: "rgba(247, 244, 243, 0.56)",
  subtle: "rgba(247, 244, 243, 0.46)",
} as const;

const COMPETITOR_TABS: readonly { key: RaceCompetitorPreset; label: string }[] = [
  { key: "publicnode", label: "PublicNode" },
  { key: "solana", label: "Solana Mainnet" },
  { key: "custom", label: "Custom WSS" },
];

type RailStatus = "idle" | "connecting" | "subscribed" | "error" | "closed";

const MAX_STORED_MATCHES = 2_000;
/** Half a minute of the busiest program: the slower rail can be seconds behind. */
const MAX_WAITING_SIGNATURES = 30_000;
const OSCILLOSCOPE_WINDOW = 20;

function safeHostFromUrl(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname || "node.bloodclient.app";
  } catch {
    return "node.bloodclient.app";
  }
}

/** The left rail goes to the node itself, not through the CDN in front of it. */
const BLOOD_RAIL_URL = atNode(BLOOD_WS_ENDPOINT);
const BLOOD_RAIL_LABEL = BLOOD_RAIL_URL.replace(/^wss?:\/\//, "");

function truncateCanvasText(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
): string {
  if (ctx.measureText(text).width <= maxWidth) return text;
  const ellipsis = "…";
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (ctx.measureText(text.slice(0, mid) + ellipsis).width <= maxWidth) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  return low > 0 ? `${text.slice(0, low).trimEnd()}${ellipsis}` : ellipsis;
}

function resolveProofFonts(): { display: string; sans: string; mono: string } {
  const fallbackDisplay = '"Bricolage Grotesque", system-ui, -apple-system, sans-serif';
  const fallbackSans = '"Instrument Sans", system-ui, -apple-system, sans-serif';
  const fallbackMono = '"Red Hat Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';

  if (typeof window === "undefined" || typeof document === "undefined") {
    return { display: fallbackDisplay, sans: fallbackSans, mono: fallbackMono };
  }

  const rootStyle = window.getComputedStyle(document.documentElement);
  const displayVar = rootStyle.getPropertyValue("--font-headline").trim();
  const sansVar = rootStyle.getPropertyValue("--font-text").trim();
  const monoVar = rootStyle.getPropertyValue("--font-bytes").trim();

  return {
    display: displayVar ? `${displayVar}, ${fallbackDisplay}` : fallbackDisplay,
    sans: sansVar ? `${sansVar}, ${fallbackSans}` : fallbackSans,
    mono: monoVar ? `${monoVar}, ${fallbackMono}` : fallbackMono,
  };
}

function formatUtcTimestamp(date: Date): string {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, "0");
  const d = String(date.getUTCDate()).padStart(2, "0");
  const hh = String(date.getUTCHours()).padStart(2, "0");
  const mm = String(date.getUTCMinutes()).padStart(2, "0");
  return `${y}-${m}-${d} ${hh}:${mm} UTC`;
}

function drawBloodDropGlyph(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  px = 2,
): void {
  const rows = [
    "..1..",
    "..1..",
    ".121.",
    ".121.",
    "12111",
    "11111",
    ".111.",
  ];
  for (let r = 0; r < rows.length; r++) {
    for (let c = 0; c < rows[r].length; c++) {
      const ch = rows[r][c];
      if (ch === ".") continue;
      ctx.fillStyle = ch === "2" ? PROOF_PALETTE.accent : PROOF_PALETTE.crimson;
      ctx.fillRect(x + c * px, y + r * px, px, px);
    }
  }
}

/**
 * Renders a crisp 2400x1350 HiDPI (1200x675 @ 2x) Canvas2D Race Proof PNG matching
 * Blood Client's obsidian/bone/crimson industrial visual system with strict host redaction.
 */
function renderRaceProofCanvas(opts: {
  matches: readonly RaceMatch[];
  competitorLabel: string;
  filterLabel: string;
  specEnabled: boolean;
}): HTMLCanvasElement | null {
  if (typeof document === "undefined" || opts.matches.length === 0) return null;

  const canvas = document.createElement("canvas");
  canvas.width = RACE_PROOF_WIDTH * RACE_PROOF_SCALE;
  canvas.height = RACE_PROOF_HEIGHT * RACE_PROOF_SCALE;

  const ctx = canvas.getContext("2d");
  if (!ctx) return null;

  ctx.scale(RACE_PROOF_SCALE, RACE_PROOF_SCALE);
  ctx.textBaseline = "alphabetic";

  const fonts = resolveProofFonts();
  const safeCompetitor = redactCompetitorHost(opts.competitorLabel);
  const stats = computeRaceStats(opts.matches);
  const recentRows = opts.matches.slice(0, 7);

  let chartScaleMs = 60;
  for (const row of recentRows) {
    const abs = Math.abs(row.deltaMs);
    if (abs > chartScaleMs) chartScaleMs = abs;
  }

  // 1. Obsidian ground + restrained top-left crimson radial wash + 4px crimson top rule
  ctx.fillStyle = PROOF_PALETTE.bg;
  ctx.fillRect(0, 0, RACE_PROOF_WIDTH, RACE_PROOF_HEIGHT);

  const wash = ctx.createRadialGradient(0, 0, 0, 0, 0, 520);
  wash.addColorStop(0, "rgba(211, 32, 43, 0.14)");
  wash.addColorStop(0.55, "rgba(211, 32, 43, 0.04)");
  wash.addColorStop(1, "rgba(5, 5, 5, 0)");
  ctx.fillStyle = wash;
  ctx.fillRect(0, 0, RACE_PROOF_WIDTH, 320);

  ctx.fillStyle = PROOF_PALETTE.crimson;
  ctx.fillRect(0, 0, RACE_PROOF_WIDTH, 4);

  const padX = 48;
  const contentW = RACE_PROOF_WIDTH - padX * 2;
  const rightEdge = RACE_PROOF_WIDTH - padX;

  // 2. Header Band
  drawBloodDropGlyph(ctx, padX, 34, 2);

  ctx.textAlign = "left";
  ctx.font = `700 12px ${fonts.mono}`;
  ctx.fillStyle = PROOF_PALETTE.accent;
  ctx.fillText("BLOOD CLIENT", padX + 18, 46);
  const brandW = ctx.measureText("BLOOD CLIENT").width;

  ctx.font = `500 12px ${fonts.mono}`;
  ctx.fillStyle = PROOF_PALETTE.muted;
  ctx.fillText("  ·  PRE-BLOCK TIME MACHINE  ·  LIVE WS ARRIVAL RACE", padX + 18 + brandW, 46);

  ctx.font = `700 30px ${fonts.display}`;
  ctx.fillStyle = PROOF_PALETTE.bone;
  ctx.fillText(
    truncateCanvasText(ctx, `Blood WS vs ${safeCompetitor}`, 720),
    padX,
    88,
  );

  ctx.textAlign = "right";
  ctx.font = `600 12.5px ${fonts.mono}`;
  ctx.fillStyle = "rgba(247, 244, 243, 0.80)";
  const routeLine = `Direct · ${BLOOD_RAIL_LABEL} · ${opts.filterLabel}`;
  ctx.fillText(truncateCanvasText(ctx, routeLine, 380), rightEdge, 50);

  ctx.font = `500 12px ${fonts.mono}`;
  ctx.fillStyle = PROOF_PALETTE.subtle;
  ctx.fillText(
    `${formatUtcTimestamp(new Date())} · ${opts.specEnabled ? "bloodSpecSubscribe" : "blockSubscribe"} vs logsSubscribe`,
    rightEdge,
    74,
  );

  // 3. 4-Column Hairline KPI Scoreboard
  const kpiY = 112;
  const kpiH = 98;
  const colW = contentW / 4;

  ctx.fillStyle = PROOF_PALETTE.panel;
  ctx.fillRect(padX, kpiY, contentW, kpiH);
  ctx.strokeStyle = PROOF_PALETTE.border;
  ctx.lineWidth = 1;
  ctx.strokeRect(padX + 0.5, kpiY + 0.5, contentW - 1, kpiH - 1);

  // Top crimson rule above Median Lead cell
  ctx.fillStyle = PROOF_PALETTE.crimson;
  ctx.fillRect(padX + colW, kpiY, colW, 2);

  // Column dividers
  ctx.fillStyle = PROOF_PALETTE.border;
  for (let i = 1; i < 4; i++) {
    ctx.fillRect(padX + colW * i, kpiY, 1, kpiH);
  }

  const kpiCells = [
    {
      label: "MATCHED TXS",
      value: count(stats.matchedCount),
      sub: `${stats.bloodWins}W · ${stats.competitorWins}L · ${stats.ties}T`,
      color: PROOF_PALETTE.bone,
    },
    {
      label: "MEDIAN LEAD",
      value: formatSignedLead(stats.medianLeadMs),
      sub: `mean ${formatSignedLead(stats.meanLeadMs)}`,
      color:
        stats.medianLeadMs !== null && stats.medianLeadMs > 0
          ? PROOF_PALETTE.up
          : stats.medianLeadMs !== null && stats.medianLeadMs < 0
            ? PROOF_PALETTE.warn
            : PROOF_PALETTE.bone,
    },
    {
      label: "P95 LEAD",
      value: formatSignedLead(stats.p95LeadMs),
      sub: `p5 ${formatSignedLead(stats.p5LeadMs)}`,
      color:
        stats.p95LeadMs !== null && stats.p95LeadMs > 0
          ? PROOF_PALETTE.up
          : PROOF_PALETTE.bone,
    },
    {
      label: "BLOOD WIN RATE",
      value:
        stats.bloodWinRatePct !== null ? `${stats.bloodWinRatePct.toFixed(1)}%` : "—",
      sub: `vs ${safeCompetitor}`,
      color:
        stats.bloodWinRatePct !== null && stats.bloodWinRatePct >= 50
          ? PROOF_PALETTE.up
          : PROOF_PALETTE.warn,
    },
  ];

  kpiCells.forEach((cell, i) => {
    const x = padX + colW * i + 20;
    ctx.textAlign = "left";
    ctx.font = `600 12px ${fonts.mono}`;
    ctx.fillStyle = PROOF_PALETTE.muted;
    ctx.fillText(cell.label, x, kpiY + 25);

    ctx.font = `700 28px ${fonts.mono}`;
    ctx.fillStyle = cell.color;
    ctx.fillText(truncateCanvasText(ctx, cell.value, colW - 36), x, kpiY + 63);

    ctx.font = `500 12px ${fonts.mono}`;
    ctx.fillStyle = PROOF_PALETTE.muted;
    ctx.fillText(truncateCanvasText(ctx, cell.sub, colW - 36), x, kpiY + 84);
  });

  // 4. Dual-Track Matched Mainnet Arrival Table (Latest 7 Matched Txs)
  const tableY = 228;
  const headerH = 34;
  const rowH = 51;
  const tableH = headerH + Math.max(recentRows.length, 1) * rowH;

  ctx.fillStyle = PROOF_PALETTE.panel;
  ctx.fillRect(padX, tableY, contentW, tableH);
  ctx.strokeStyle = PROOF_PALETTE.border;
  ctx.lineWidth = 1;
  ctx.strokeRect(padX + 0.5, tableY + 0.5, contentW - 1, tableH - 1);

  ctx.fillStyle = "rgba(255, 255, 255, 0.025)";
  ctx.fillRect(padX + 1, tableY + 1, contentW - 2, headerH - 1);
  ctx.fillStyle = PROOF_PALETTE.border;
  ctx.fillRect(padX, tableY + headerH, contentW, 1);

  const sigX = padX + 20;
  const slotX = padX + 210;
  const bloodBarX = padX + 345;
  const barW = 290;
  const peerBarX = bloodBarX + barW + 26;
  const deltaRightX = rightEdge - 20;

  ctx.textAlign = "left";
  ctx.font = `600 12px ${fonts.mono}`;
  ctx.fillStyle = PROOF_PALETTE.muted;
  ctx.fillText("TX SIGNATURE", sigX, tableY + 21);
  ctx.fillText("SLOT", slotX, tableY + 21);
  ctx.fillText("BLOOD WS (RELATIVE)", bloodBarX, tableY + 21);
  ctx.fillText(
    truncateCanvasText(ctx, `${safeCompetitor.toUpperCase()} (RELATIVE)`, barW),
    peerBarX,
    tableY + 21,
  );
  ctx.textAlign = "right";
  ctx.fillText("DELTA", deltaRightX, tableY + 21);

  recentRows.forEach((row, idx) => {
    const rowTop = tableY + headerH + idx * rowH;
    if (idx % 2 === 1) {
      ctx.fillStyle = "rgba(255, 255, 255, 0.012)";
      ctx.fillRect(padX + 1, rowTop, contentW - 2, rowH);
    }
    if (idx > 0) {
      ctx.fillStyle = PROOF_PALETTE.divider;
      ctx.fillRect(padX + 1, rowTop, contentW - 2, 1);
    }

    const bloodOffset = row.deltaMs >= 0 ? 0 : Math.abs(row.deltaMs);
    const peerOffset = row.deltaMs >= 0 ? row.deltaMs : 0;

    // Signature
    ctx.textAlign = "left";
    ctx.font = `600 12.5px ${fonts.mono}`;
    ctx.fillStyle = PROOF_PALETTE.bone;
    ctx.fillText(short(row.signature, 6), sigX, rowTop + 30);

    // Slot
    ctx.font = `500 12px ${fonts.mono}`;
    ctx.fillStyle = PROOF_PALETTE.muted;
    ctx.fillText(row.slot ? `#${count(row.slot)}` : "—", slotX, rowTop + 30);

    // Blood rail relative bar
    ctx.font = `600 12px ${fonts.mono}`;
    ctx.fillStyle = bloodOffset === 0 ? PROOF_PALETTE.up : PROOF_PALETTE.bone;
    ctx.fillText(
      bloodOffset === 0 ? "0.0 ms (first)" : `+${bloodOffset.toFixed(1)} ms`,
      bloodBarX,
      rowTop + 21,
    );
    ctx.fillStyle = PROOF_PALETTE.track;
    ctx.fillRect(bloodBarX, rowTop + 30, barW, 7);
    const bloodFill =
      bloodOffset === 0
        ? 10
        : Math.max(10, Math.min(barW, Math.round((bloodOffset / chartScaleMs) * barW)));
    ctx.fillStyle = bloodOffset === 0 ? PROOF_PALETTE.crimson : "rgba(211, 32, 43, 0.55)";
    ctx.fillRect(bloodBarX, rowTop + 30, bloodFill, 7);

    // Competitor rail relative bar
    ctx.font = `600 12px ${fonts.mono}`;
    ctx.fillStyle = peerOffset === 0 ? PROOF_PALETTE.warn : "rgba(247, 244, 243, 0.78)";
    ctx.fillText(
      peerOffset === 0 ? "0.0 ms (first)" : `+${peerOffset.toFixed(1)} ms`,
      peerBarX,
      rowTop + 21,
    );
    ctx.fillStyle = PROOF_PALETTE.track;
    ctx.fillRect(peerBarX, rowTop + 30, barW, 7);
    const peerFill =
      peerOffset === 0
        ? 10
        : Math.max(10, Math.min(barW, Math.round((peerOffset / chartScaleMs) * barW)));
    ctx.fillStyle = PROOF_PALETTE.peerBar;
    ctx.fillRect(peerBarX, rowTop + 30, peerFill, 7);

    // Signed Delta
    ctx.textAlign = "right";
    ctx.font = `700 13px ${fonts.mono}`;
    ctx.fillStyle =
      row.deltaMs > 0
        ? PROOF_PALETTE.up
        : row.deltaMs < 0
          ? PROOF_PALETTE.warn
          : PROOF_PALETTE.muted;
    ctx.fillText(formatSignedLead(row.deltaMs), deltaRightX, rowTop + 30);
  });

  // 5. Footer Bar
  const footerY = 642;
  ctx.textAlign = "left";
  ctx.font = `500 12px ${fonts.mono}`;
  ctx.fillStyle = PROOF_PALETTE.subtle;
  ctx.fillText(
    "Client-clock deltaMs = competitor - blood · Browser-direct WSS · EU Amsterdam vs leader geography",
    padX,
    footerY,
  );

  const footerBrand = "bloodclient.app/race";
  ctx.textAlign = "right";
  ctx.font = `700 14px ${fonts.mono}`;
  ctx.fillStyle = PROOF_PALETTE.bone;
  ctx.fillText(footerBrand, rightEdge, footerY);
  const footerBrandW = ctx.measureText(footerBrand).width;

  ctx.fillStyle = PROOF_PALETTE.crimson;
  ctx.fillRect(rightEdge - footerBrandW - 18, footerY - 10, 8, 8);

  return canvas;
}

function railStatusLabel(status: RailStatus): { text: string; tone: string } {
  switch (status) {
    case "subscribed":
      return { text: "Streaming", tone: "text-up" };
    case "connecting":
      return { text: "Connecting…", tone: "text-accent" };
    case "error":
      return { text: "Error", tone: "text-down" };
    case "closed":
      return { text: "Closed", tone: "text-[#fbbf24]" };
    default:
      return { text: "Idle", tone: "text-white/50" };
  }
}

/**
 * "Pre-Block Time Machine" (`/race`): opens two simultaneous WebSockets directly from the
 * visitor's browser, joins identical mainnet transaction signatures on the client clock, and
 * renders a live dual-track oscilloscope, honest scoreboard, and 2400x1350 Proof PNG export.
 */
export function RaceClient() {
  const [competitorPreset, setCompetitorPreset] = useState<RaceCompetitorPreset>("publicnode");
  const [customWssUrl, setCustomWssUrl] = useState("");
  const [customTouched, setCustomTouched] = useState(false);
  // Little traffic, so that the lead is that of the network and not that of the smaller stream.
  const [filterKey, setFilterKey] = useState<RaceFilterKey>("raydium");
  const [useSpecSubscribe, setUseSpecSubscribe] = useState(true);

  const [racing, setRacing] = useState(false);
  const [bloodStatus, setBloodStatus] = useState<RailStatus>("idle");
  const [compStatus, setCompStatus] = useState<RailStatus>("idle");
  const [bloodError, setBloodError] = useState<string | null>(null);
  const [compError, setCompError] = useState<string | null>(null);
  const [specSupported, setSpecSupported] = useState<boolean | null>(null);

  const [matches, setMatches] = useState<RaceMatch[]>([]);
  const [bloodSeen, setBloodSeen] = useState(0);
  const [compSeen, setCompSeen] = useState(0);
  const [activeCompetitorLabel, setActiveCompetitorLabel] = useState<string>(
    RACE_COMPETITOR_PRESETS.publicnode.label,
  );
  const [activeCompetitorShort, setActiveCompetitorShort] = useState<string>(
    RACE_COMPETITOR_PRESETS.publicnode.shortLabel,
  );
  const [hoveredWaveIdx, setHoveredWaveIdx] = useState<number | null>(null);
  const [copiedProof, setCopiedProof] = useState(false);
  const [exportedPng, setExportedPng] = useState(false);

  const bloodWsRef = useRef<WebSocket | null>(null);
  const compWsRef = useRef<WebSocket | null>(null);
  const joinerRef = useRef<SignatureJoiner>(
    createSignatureJoiner({ maxPending: MAX_WAITING_SIGNATURES, maxMatchedMemory: MAX_WAITING_SIGNATURES }),
  );
  const freshMatchesRef = useRef<RaceMatch[]>([]);
  const sessionIdRef = useRef(0);
  const customInputRef = useRef<HTMLInputElement>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const exportTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const countFlushTimerRef = useRef<ReturnType<typeof setInterval> | undefined>(undefined);

  const activeFilter = useMemo(
    () => RACE_FILTER_PRESETS.find((f) => f.key === filterKey) ?? RACE_FILTER_PRESETS[0],
    [filterKey],
  );

  const customValidation = useMemo(
    () => validateCustomWssUrl(customWssUrl),
    [customWssUrl],
  );

  const selectedCompetitorMeta = useMemo(() => {
    if (competitorPreset === "publicnode") {
      return {
        label: RACE_COMPETITOR_PRESETS.publicnode.label,
        shortLabel: RACE_COMPETITOR_PRESETS.publicnode.shortLabel,
        host: safeHostFromUrl(RACE_COMPETITOR_PRESETS.publicnode.url),
      };
    }
    if (competitorPreset === "solana") {
      return {
        label: RACE_COMPETITOR_PRESETS.solana.label,
        shortLabel: RACE_COMPETITOR_PRESETS.solana.shortLabel,
        host: safeHostFromUrl(RACE_COMPETITOR_PRESETS.solana.url),
      };
    }
    const host = customValidation.ok ? redactCompetitorHost(customValidation.url) : "Custom WSS";
    return {
      label: host,
      shortLabel: host,
      host,
    };
  }, [competitorPreset, customValidation]);

  const stopSockets = useCallback(() => {
    sessionIdRef.current += 1;
    clearInterval(countFlushTimerRef.current);
    countFlushTimerRef.current = undefined;

    for (const ref of [bloodWsRef, compWsRef]) {
      const ws = ref.current;
      ref.current = null;
      if (ws) {
        ws.onopen = null;
        ws.onmessage = null;
        ws.onerror = null;
        ws.onclose = null;
        try {
          ws.close();
        } catch {
          // Ignore close errors.
        }
      }
    }
    setRacing(false);
    setBloodStatus("idle");
    setCompStatus("idle");
  }, []);

  useEffect(() => {
    return () => {
      stopSockets();
      clearTimeout(copyTimerRef.current);
      clearTimeout(exportTimerRef.current);
    };
  }, [stopSockets]);

  const handleStartRace = useCallback(() => {
    let targetUrl: string;
    let targetLabel: string;
    let targetShort: string;

    if (competitorPreset === "custom") {
      setCustomTouched(true);
      const checked = validateCustomWssUrl(customWssUrl);
      if (!checked.ok) {
        customInputRef.current?.focus();
        return;
      }
      targetUrl = checked.url;
      const safeHost = redactCompetitorHost(checked.url);
      targetLabel = safeHost;
      targetShort = safeHost;
    } else {
      const presetSpec = RACE_COMPETITOR_PRESETS[competitorPreset];
      targetUrl = presetSpec.url;
      targetLabel = presetSpec.label;
      targetShort = presetSpec.shortLabel;
    }

    stopSockets();
    const sid = sessionIdRef.current + 1;
    sessionIdRef.current = sid;

    joinerRef.current.reset();
    freshMatchesRef.current = [];
    setMatches([]);
    setBloodSeen(0);
    setCompSeen(0);
    setBloodError(null);
    setCompError(null);
    setSpecSupported(null);
    setCopiedProof(false);
    setExportedPng(false);
    setActiveCompetitorLabel(targetLabel);
    setActiveCompetitorShort(targetShort);
    setRacing(true);
    setBloodStatus("connecting");
    setCompStatus("connecting");

    const requests = raceRequests(activeFilter.programId, useSpecSubscribe);

    const handleArrival = (side: RaceSide, rawData: string, arrivedMs: number) => {
      if (sessionIdRef.current !== sid) return;

      // Inspect subscription acks or -32601 on specSubscribe cleanly.
      if (rawData.includes('"id":1') || rawData.includes('"id":2') || rawData.includes('"id": 1') || rawData.includes('"id": 2')) {
        try {
          const obj = asPlainObj(JSON.parse(rawData));
          if (obj && obj.id === 1) {
            if (obj.error) {
              const errObj = asPlainObj(obj.error);
              const msg =
                typeof errObj?.message === "string" ? errObj.message : "Subscription rejected";
              if (side === "blood") {
                setBloodError(msg);
                setBloodStatus("error");
              } else {
                setCompError(msg);
                setCompStatus("error");
              }
            } else if (side === "blood") {
              setBloodStatus("subscribed");
            } else {
              setCompStatus("subscribed");
            }
            return;
          }
          if (obj && obj.id === 2 && side === "blood") {
            setSpecSupported(!obj.error);
            return;
          }
        } catch {
          // Fall through to notification parser.
        }
      }

      const arrivals = extractWsTxArrivals(rawData);
      if (arrivals.length === 0) return;

      if (side === "blood") setBloodStatus("subscribed");
      else setCompStatus("subscribed");

      for (const { signature, slot, channel } of arrivals) {
        const matched = joinerRef.current.record(side, signature, arrivedMs, slot, channel);
        if (matched) freshMatchesRef.current.push(matched);
      }
    };

    // Hundreds of frames a second come in: a render for each would hold up the next one and with it the clock.
    countFlushTimerRef.current = setInterval(() => {
      if (sessionIdRef.current !== sid) return;
      const counts = joinerRef.current.getCounts();
      setBloodSeen(counts.bloodSeen);
      setCompSeen(counts.competitorSeen);
      const fresh = freshMatchesRef.current;
      if (fresh.length === 0) return;
      freshMatchesRef.current = [];
      setMatches((prev) => [...fresh.reverse(), ...prev].slice(0, MAX_STORED_MATCHES));
    }, 350);

    // 1. Open Blood WebSocket directly from browser
    try {
      const bws = new WebSocket(BLOOD_RAIL_URL);
      bloodWsRef.current = bws;

      bws.onopen = () => {
        if (sessionIdRef.current !== sid) return;
        try {
          for (const request of requests.blood) bws.send(request);
        } catch {
          setBloodError("Failed to send subscribe frame");
          setBloodStatus("error");
        }
      };

      bws.onmessage = (event) => {
        const arrivedMs = performance.now();
        if (typeof event.data === "string") {
          handleArrival("blood", event.data, arrivedMs);
        }
      };

      bws.onerror = () => {
        if (sessionIdRef.current !== sid) return;
        setBloodError("WebSocket connection error");
        setBloodStatus("error");
      };

      bws.onclose = (ev) => {
        if (sessionIdRef.current !== sid) return;
        setBloodStatus((prev) => (prev === "error" ? prev : "closed"));
        if (ev.code !== 1000) {
          setBloodError((prev) => prev ?? `Closed (code ${ev.code})`);
        }
      };
    } catch {
      setBloodError("Could not open Blood WebSocket");
      setBloodStatus("error");
    }

    // 2. Open Competitor WebSocket directly from browser (API key never leaves browser RAM)
    try {
      const cws = new WebSocket(targetUrl);
      compWsRef.current = cws;

      cws.onopen = () => {
        if (sessionIdRef.current !== sid) return;
        try {
          for (const request of requests.competitor) cws.send(request);
        } catch {
          setCompError("Failed to send subscribe frame");
          setCompStatus("error");
        }
      };

      cws.onmessage = (event) => {
        const arrivedMs = performance.now();
        if (typeof event.data === "string") {
          handleArrival("competitor", event.data, arrivedMs);
        }
      };

      cws.onerror = () => {
        if (sessionIdRef.current !== sid) return;
        setCompError("Blocked, rate-limited, or unreachable WSS");
        setCompStatus("error");
      };

      cws.onclose = (ev) => {
        if (sessionIdRef.current !== sid) return;
        setCompStatus((prev) => (prev === "error" ? prev : "closed"));
        if (ev.code !== 1000) {
          setCompError((prev) => prev ?? `Closed (code ${ev.code})`);
        }
      };
    } catch {
      setCompError("Could not open competitor WebSocket");
      setCompStatus("error");
    }
  }, [activeFilter.programId, competitorPreset, customWssUrl, stopSockets, useSpecSubscribe]);

  const handleReset = () => {
    joinerRef.current.reset();
    freshMatchesRef.current = [];
    setMatches([]);
    setBloodSeen(0);
    setCompSeen(0);
    setCopiedProof(false);
    setExportedPng(false);
  };

  const handleCopyProof = async () => {
    if (matches.length === 0) return;
    const text = formatRaceProof(matches, activeCompetitorLabel, activeFilter.label);
    if (!(await toClipboard(text))) return;
    setCopiedProof(true);
    clearTimeout(copyTimerRef.current);
    copyTimerRef.current = setTimeout(() => setCopiedProof(false), 1500);
  };

  const handleExportPng = useCallback(() => {
    if (matches.length === 0) return;
    const canvas = renderRaceProofCanvas({
      matches,
      competitorLabel: activeCompetitorLabel,
      filterLabel: activeFilter.label,
      specEnabled: useSpecSubscribe && specSupported === true,
    });
    if (!canvas) return;

    const triggerDownload = (href: string, revoke: boolean) => {
      const link = document.createElement("a");
      link.href = href;
      link.download = RACE_PROOF_FILENAME;
      link.rel = "noopener";
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      if (revoke) {
        setTimeout(() => URL.revokeObjectURL(href), 1500);
      }
      setExportedPng(true);
      clearTimeout(exportTimerRef.current);
      exportTimerRef.current = setTimeout(() => setExportedPng(false), 1500);
    };

    if (typeof canvas.toBlob === "function") {
      canvas.toBlob((blob) => {
        if (blob) {
          triggerDownload(URL.createObjectURL(blob), true);
        } else {
          triggerDownload(canvas.toDataURL("image/png"), false);
        }
      }, "image/png");
    } else {
      triggerDownload(canvas.toDataURL("image/png"), false);
    }
  }, [activeCompetitorLabel, activeFilter.label, matches, specSupported, useSpecSubscribe]);

  const stats = useMemo(() => computeRaceStats(matches), [matches]);
  const recentMatches = useMemo(() => matches.slice(0, OSCILLOSCOPE_WINDOW), [matches]);
  // Oldest -> newest left-to-right for the waveform oscilloscope bar strip
  const waveSeries = useMemo(() => [...recentMatches].reverse(), [recentMatches]);

  const scaleMaxMs = useMemo(() => {
    let peak = 80;
    for (const m of recentMatches) {
      const abs = Math.abs(m.deltaMs);
      if (abs > peak) peak = abs;
    }
    return peak;
  }, [recentMatches]);

  const activeWavePoint =
    waveSeries.length > 0
      ? waveSeries[
          hoveredWaveIdx !== null && hoveredWaveIdx < waveSeries.length
            ? hoveredWaveIdx
            : waveSeries.length - 1
        ]
      : null;

  const showCustomError =
    competitorPreset === "custom" && customTouched && !customValidation.ok;
  const displayCompShort = racing || matches.length > 0 ? activeCompetitorShort : selectedCompetitorMeta.shortLabel;
  const bloodState = railStatusLabel(bloodStatus);
  const compState = railStatusLabel(compStatus);

  return (
    <div className="min-w-0 space-y-5 pb-10">
      <Banner
        title="Pre-Block Time Machine"
        lead="Two simultaneous browser-direct WebSockets racing identical mainnet transactions on your client clock. Zero server proxy, zero key leakage."
        art={RACE_HERO_ART}
      />

      {/* 1. Dual-Rail Connection Control Panel */}
      <ExplorerSection
        title="Browser-Direct WebSocket Race"
        right={
          <div className="flex flex-wrap items-center gap-3 font-mono text-[12px] tabular-nums">
            <span>
              <span className="text-white/50">Blood </span>
              <span className={`font-semibold ${bloodState.tone}`}>{bloodState.text}</span>
            </span>
            <span>
              <span className="text-white/50">{displayCompShort} </span>
              <span className={`font-semibold ${compState.tone}`}>{compState.text}</span>
            </span>
          </div>
        }
        className="min-w-0"
      >
        <div className="space-y-3 border-b border-white/10 bg-white/[0.015] px-4 py-3.5">
          {/* Row 1: Competitor Selector + Primary CTAs */}
          <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
            <div className="flex flex-col gap-2.5 sm:flex-row sm:flex-wrap sm:items-center">
              {/* Competitor WSS Preset Tabs */}
              <div
                role="tablist"
                aria-label="Competitor WebSocket endpoint"
                className="inline-flex w-full items-center rounded-[8px] border border-white/10 bg-ink p-0.5 sm:w-auto"
              >
                {COMPETITOR_TABS.map((tab) => {
                  const selected = competitorPreset === tab.key;
                  return (
                    <button
                      key={tab.key}
                      type="button"
                      role="tab"
                      aria-selected={selected}
                      onClick={() => {
                        if (racing) stopSockets();
                        setCompetitorPreset(tab.key);
                        if (tab.key !== "custom") setCustomTouched(false);
                      }}
                      className={`flex-1 whitespace-nowrap rounded-[6px] px-2.5 py-1.5 text-[12px] font-semibold transition-colors sm:flex-none sm:px-3 sm:py-1 ${
                        selected ? "bg-well text-bone" : "text-white/60 hover:text-white/90"
                      }`}
                    >
                      {tab.label}
                    </button>
                  );
                })}
              </div>

              {/* Filter Selector */}
              <div className="flex items-center gap-2">
                <label
                  htmlFor="race-filter-select"
                  className="shrink-0 font-mono text-[12px] text-white/55"
                >
                  Filter
                </label>
                <select
                  id="race-filter-select"
                  value={filterKey}
                  onChange={(e) => {
                    if (racing) stopSockets();
                    setFilterKey(e.target.value as RaceFilterKey);
                  }}
                  className="h-8 rounded-[7px] border border-white/12 bg-ink px-2.5 font-mono text-[12px] text-bone focus:border-accent/65 focus:outline-none"
                >
                  {RACE_FILTER_PRESETS.map((preset) => (
                    <option key={preset.key} value={preset.key}>
                      {preset.label}
                    </option>
                  ))}
                </select>
              </div>

              {/* Optional bloodSpecSubscribe toggle */}
              <label className="inline-flex cursor-pointer items-center gap-2 font-mono text-[12px] text-white/75 select-none">
                <input
                  type="checkbox"
                  checked={useSpecSubscribe}
                  onChange={(e) => {
                    if (racing) stopSockets();
                    setUseSpecSubscribe(e.target.checked);
                  }}
                  className="sr-only"
                />
                <span
                  aria-hidden
                  className={`grid size-4 place-items-center rounded-[4px] border transition-colors ${
                    useSpecSubscribe
                      ? "border-accent bg-blood text-white"
                      : "border-white/25 bg-ink text-transparent"
                  }`}
                >
                  <Check size={11} weight="bold" />
                </span>
                <span>bloodSpecSubscribe</span>
              </label>
            </div>

            {/* Action Buttons */}
            <div className="flex flex-wrap items-center gap-2">
              {racing ? (
                <button
                  type="button"
                  onClick={stopSockets}
                  className="inline-flex h-9 items-center gap-1.5 rounded-[8px] border border-down/50 bg-down/15 px-3.5 text-[12.5px] font-semibold text-bone transition-colors hover:border-down/75 hover:bg-down/25"
                >
                  <Stop size={13} weight="fill" aria-hidden />
                  <span>Stop Race</span>
                </button>
              ) : (
                <button
                  type="button"
                  onClick={handleStartRace}
                  className="inline-flex h-9 items-center gap-1.5 rounded-[8px] bg-blood px-4 text-[12.5px] font-semibold text-white transition-colors hover:bg-[#e52a35]"
                >
                  {matches.length > 0 ? (
                    <ArrowClockwise size={14} weight="bold" aria-hidden />
                  ) : (
                    <Play size={13} weight="fill" aria-hidden />
                  )}
                  <span>{matches.length > 0 ? "Restart Race" : "Start Live Race"}</span>
                </button>
              )}

              {matches.length > 0 && (
                <>
                  <button
                    type="button"
                    onClick={() => void handleCopyProof()}
                    className={`inline-flex h-9 items-center gap-1.5 rounded-[8px] border border-white/12 bg-white/[0.02] px-3 text-[12.5px] font-medium transition-colors hover:border-white/25 ${
                      copiedProof ? "border-up/40 text-up" : "text-white/80 hover:text-white"
                    }`}
                  >
                    {copiedProof ? (
                      <Check size={13} weight="bold" aria-hidden />
                    ) : (
                      <Copy size={13} weight="bold" aria-hidden />
                    )}
                    <span>{copiedProof ? "Copied Proof" : "Copy Proof"}</span>
                  </button>

                  <button
                    type="button"
                    onClick={handleExportPng}
                    className={`inline-flex h-9 items-center gap-1.5 rounded-[8px] border border-white/12 bg-white/[0.02] px-3 text-[12.5px] font-medium transition-colors hover:border-white/25 ${
                      exportedPng ? "border-up/40 text-up" : "text-white/80 hover:text-white"
                    }`}
                  >
                    {exportedPng ? (
                      <Check size={13} weight="bold" aria-hidden />
                    ) : (
                      <DownloadSimple size={13} weight="bold" aria-hidden />
                    )}
                    <span>{exportedPng ? "Exported PNG" : "Export Race Proof PNG"}</span>
                  </button>

                  <button
                    type="button"
                    onClick={handleReset}
                    aria-label="Clear race results"
                    title="Clear race results"
                    className="inline-grid size-9 place-items-center rounded-[8px] border border-white/12 bg-white/[0.02] text-white/60 transition-colors hover:border-white/25 hover:text-white"
                  >
                    <Trash size={14} weight="bold" aria-hidden />
                  </button>
                </>
              )}
            </div>
          </div>

          {/* Custom WSS URL Input (Helius / Triton / QuickNode / Shyft) */}
          {competitorPreset === "custom" && (
            <div className="space-y-1.5">
              <label htmlFor="race-custom-wss" className="sr-only">
                Custom Helius, Triton, QuickNode, or Shyft WSS URL
              </label>
              <input
                ref={customInputRef}
                id="race-custom-wss"
                type="url"
                inputMode="url"
                autoComplete="off"
                spellCheck={false}
                value={customWssUrl}
                onChange={(e) => {
                  setCustomWssUrl(e.target.value);
                  if (!customTouched && e.target.value.trim().length > 0) {
                    setCustomTouched(true);
                  }
                }}
                onBlur={() => {
                  if (customWssUrl.trim().length > 0) setCustomTouched(true);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !racing) {
                    e.preventDefault();
                    handleStartRace();
                  }
                }}
                placeholder="wss://mainnet.helius-rpc.com/?api-key=... (Helius / Triton / QuickNode / Shyft)"
                aria-invalid={showCustomError}
                className={`block h-9 w-full min-w-0 rounded-[8px] border bg-ink px-3 font-mono text-[12.5px] text-bone placeholder:text-white/35 transition-colors focus:outline-none ${
                  showCustomError
                    ? "border-down/70 focus:border-down"
                    : "border-white/12 focus:border-accent/65"
                }`}
              />
              <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 text-[12px]">
                <p className="font-mono text-white/55">
                  Opened directly from your browser — API keys stay in client RAM and are stripped to bare hostname in proofs and PNG exports.
                </p>
                {showCustomError && !customValidation.ok && (
                  <p role="alert" className="font-mono text-down">
                    {customValidation.reason}
                  </p>
                )}
              </div>
            </div>
          )}

          {/* Dual-Rail Active Endpoint Readout */}
          <div className="grid grid-cols-1 gap-px overflow-hidden rounded-[9px] border border-white/10 bg-white/10 sm:grid-cols-2">
            <div className="min-w-0 bg-ink px-3.5 py-2.5 font-mono text-[12px]">
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold text-accent">Left Rail · Blood Client</span>
                <span className="tabular-nums text-white/60">{count(bloodSeen)} signatures</span>
              </div>
              <p className="mt-0.5 truncate text-bone">{BLOOD_RAIL_URL}</p>
              {bloodError && <p className="mt-0.5 truncate text-down">{bloodError}</p>}
            </div>

            <div className="min-w-0 bg-ink px-3.5 py-2.5 font-mono text-[12px]">
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold text-white/80">
                  Right Rail · {displayCompShort}
                </span>
                <span className="tabular-nums text-white/60">{count(compSeen)} logs</span>
              </div>
              <p className="mt-0.5 truncate text-white/80">
                {competitorPreset === "custom" && !customValidation.ok
                  ? "Enter a wss:// endpoint above"
                  : `wss://${selectedCompetitorMeta.host}`}
              </p>
              {compError && <p className="mt-0.5 truncate text-down">{compError}</p>}
            </div>
          </div>
        </div>

        {/* 2. Honest Live 4-Column Scoreboard Strip */}
        <dl
          aria-label="Live WebSocket arrival race scoreboard"
          className="grid grid-cols-2 gap-px border-b border-white/10 bg-white/10 lg:grid-cols-4"
        >
          <div className="min-w-0 bg-panel px-4 py-3">
            <dt className="text-[12px] font-medium text-white/60">Matched Txs</dt>
            <dd className="mt-1 font-mono text-[20px] font-bold leading-tight tabular-nums text-bone">
              {count(stats.matchedCount)}
            </dd>
            <p className="mt-0.5 truncate font-mono text-[12px] tabular-nums text-white/55">
              {stats.bloodWins}W · {stats.competitorWins}L · {stats.ties}T
            </p>
          </div>

          <div className="relative min-w-0 bg-panel px-4 py-3">
            <span aria-hidden className="absolute inset-x-0 top-0 h-[2px] bg-blood" />
            <dt className="text-[12px] font-medium text-white/60">Median Lead (ms)</dt>
            <dd
              className={`mt-1 font-mono text-[20px] font-bold leading-tight tabular-nums ${
                stats.medianLeadMs === null
                  ? "text-white/55"
                  : stats.medianLeadMs > 0
                    ? "text-up"
                    : stats.medianLeadMs < 0
                      ? "text-[#fbbf24]"
                      : "text-bone"
              }`}
            >
              {formatSignedLead(stats.medianLeadMs)}
            </dd>
            <p className="mt-0.5 truncate font-mono text-[12px] tabular-nums text-white/55">
              Mean {formatSignedLead(stats.meanLeadMs)}
            </p>
          </div>

          <div className="min-w-0 bg-panel px-4 py-3">
            <dt className="text-[12px] font-medium text-white/60">p95 Lead (ms)</dt>
            <dd
              className={`mt-1 font-mono text-[20px] font-bold leading-tight tabular-nums ${
                stats.p95LeadMs === null
                  ? "text-white/55"
                  : stats.p95LeadMs > 0
                    ? "text-up"
                    : "text-[#fbbf24]"
              }`}
            >
              {formatSignedLead(stats.p95LeadMs)}
            </dd>
            <p className="mt-0.5 truncate font-mono text-[12px] tabular-nums text-white/55">
              p5 {formatSignedLead(stats.p5LeadMs)}
            </p>
          </div>

          <div className="min-w-0 bg-panel px-4 py-3">
            <dt className="text-[12px] font-medium text-white/60">Blood Win Rate (%)</dt>
            <dd
              className={`mt-1 font-mono text-[20px] font-bold leading-tight tabular-nums ${
                stats.bloodWinRatePct === null
                  ? "text-white/55"
                  : stats.bloodWinRatePct >= 50
                    ? "text-up"
                    : "text-[#fbbf24]"
              }`}
            >
              {stats.bloodWinRatePct !== null ? `${stats.bloodWinRatePct.toFixed(1)}%` : "—"}
            </dd>
            <p className="mt-0.5 truncate font-mono text-[12px] tabular-nums text-white/55">
              vs {displayCompShort}
            </p>
          </div>
        </dl>

        {/* 3. Live Dual-Track Oscilloscope Waveform Strip (Last 20 Matched Txs) */}
        <div className="border-b border-white/10 px-4 py-3.5">
          <div className="mb-2.5 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 text-[12px]">
            <span className="text-white/65">
              Arrival delta oscilloscope (last {OSCILLOSCOPE_WINDOW} matched txs · above line = Blood first)
            </span>
            <span className="font-mono text-[12px] tabular-nums text-bone">
              {activeWavePoint
                ? `${short(activeWavePoint.signature, 5)} · ${formatSignedLead(activeWavePoint.deltaMs)}${
                    activeWavePoint.slot ? ` · #${count(activeWavePoint.slot)}` : ""
                  }`
                : racing
                  ? "Waiting for first identical mainnet signature on both rails…"
                  : "Press Start Live Race to open both WebSockets"}
            </span>
          </div>

          <div
            className="relative flex h-[112px] items-center gap-1 rounded-[8px] border border-white/[0.08] bg-[#080809] px-2.5 py-2"
            onMouseLeave={() => setHoveredWaveIdx(null)}
          >
            {/* Zero-delta centerline */}
            <div
              aria-hidden
              className="pointer-events-none absolute inset-x-2.5 top-1/2 border-t border-dashed border-white/20"
            />

            {Array.from({ length: OSCILLOSCOPE_WINDOW }, (_, idx) => {
              const point = waveSeries[idx] ?? null;
              if (!point) {
                return (
                  <div
                    key={`empty-${idx}`}
                    className="relative flex h-full min-w-0 flex-1 items-center justify-center"
                  >
                    <span className="h-[2px] w-full bg-white/[0.07]" />
                  </div>
                );
              }

              const heightPct = Math.max(
                10,
                Math.min(48, Math.round((Math.abs(point.deltaMs) / scaleMaxMs) * 48)),
              );
              const bloodAhead = point.deltaMs >= 0;
              const isHovered = hoveredWaveIdx === idx;
              const label = `${short(point.signature, 6)} · ${formatSignedLead(point.deltaMs)}`;

              return (
                <button
                  key={point.signature}
                  type="button"
                  title={label}
                  aria-label={label}
                  onMouseEnter={() => setHoveredWaveIdx(idx)}
                  onFocus={() => setHoveredWaveIdx(idx)}
                  onBlur={() => setHoveredWaveIdx(null)}
                  className="group relative h-full min-w-0 flex-1 focus:outline-none"
                >
                  <span
                    aria-hidden
                    style={
                      bloodAhead
                        ? { bottom: "50%", height: `${heightPct}%` }
                        : { top: "50%", height: `${heightPct}%` }
                    }
                    className={`absolute inset-x-0.5 rounded-[2px] transition-colors ${
                      bloodAhead
                        ? isHovered
                          ? "bg-bone"
                          : "bg-up/85 group-hover:bg-up"
                        : isHovered
                          ? "bg-bone"
                          : "bg-[#fbbf24]/80 group-hover:bg-[#fbbf24]"
                    }`}
                  />
                </button>
              );
            })}
          </div>

          <div className="mt-1.5 flex items-center justify-between gap-2 font-mono text-[12px] tabular-nums text-white/50">
            <span>+{Math.round(scaleMaxMs)} ms Blood lead</span>
            <span>0.0 ms parity</span>
            <span>-{Math.round(scaleMaxMs)} ms {displayCompShort} lead</span>
          </div>
        </div>

        {/* 4. Dual-Track Per-Transaction Arrival Breakdown (Last 20 Matched Mainnet Txs) */}
        <div className="hidden border-b border-white/10 bg-white/[0.02] px-4 py-2 font-mono text-[12px] font-medium text-white/60 sm:grid sm:grid-cols-[152px_102px_minmax(0,1fr)_minmax(0,1fr)_94px] sm:items-center sm:gap-3">
          <span>Signature</span>
          <span>Slot</span>
          <span>Blood WS (ms)</span>
          <span className="truncate">{displayCompShort} (ms)</span>
          <span className="text-right">Delta</span>
        </div>

        {recentMatches.length > 0 ? (
          <ul className="divide-y divide-white/[0.07]">
            {recentMatches.map((row, idx) => {
              const bloodOffset = row.deltaMs >= 0 ? 0 : Math.abs(row.deltaMs);
              const peerOffset = row.deltaMs >= 0 ? row.deltaMs : 0;
              const bloodBarW =
                bloodOffset === 0
                  ? 4
                  : Math.max(8, Math.min(100, Math.round((bloodOffset / scaleMaxMs) * 100)));
              const peerBarW =
                peerOffset === 0
                  ? 4
                  : Math.max(8, Math.min(100, Math.round((peerOffset / scaleMaxMs) * 100)));
              const deltaTone =
                row.deltaMs > 0
                  ? "font-bold text-up"
                  : row.deltaMs < 0
                    ? "font-semibold text-[#fbbf24]"
                    : "text-white/65";

              return (
                <li
                  key={row.signature}
                  className={`px-4 py-2.5 font-mono text-[12px] tabular-nums transition-colors hover:bg-blood/[0.05] sm:grid sm:grid-cols-[152px_102px_minmax(0,1fr)_minmax(0,1fr)_94px] sm:items-center sm:gap-3 sm:py-2 ${
                    idx === 0 ? "border-l-2 border-l-blood bg-blood/[0.045] pl-[14px]" : ""
                  }`}
                >
                  {/* Signature + Mobile Delta */}
                  <div className="flex items-baseline justify-between gap-2 sm:block">
                    <Link
                      href={`/explorer/tx/${row.signature}`}
                      title={row.signature}
                      className="inline-flex items-center gap-1 font-semibold text-bone transition-colors hover:text-accent"
                    >
                      <span>{short(row.signature, 6)}</span>
                      <ArrowUpRight size={11} weight="bold" aria-hidden className="text-white/40" />
                    </Link>
                    <span className={`sm:hidden ${deltaTone}`}>
                      {formatSignedLead(row.deltaMs)}
                    </span>
                  </div>

                  {/* Slot */}
                  <div className="hidden text-white/65 sm:block">
                    {row.slot ? (
                      <Link
                        href={`/explorer/block/${row.slot}`}
                        className="transition-colors hover:text-white"
                      >
                        #{count(row.slot)}
                      </Link>
                    ) : (
                      "—"
                    )}
                  </div>

                  {/* Blood Track Bar */}
                  <div className="mt-1.5 sm:mt-0">
                    <div className="flex items-baseline justify-between gap-2 text-[12px]">
                      <span className="text-white/55 sm:hidden">Blood</span>
                      <span className={bloodOffset === 0 ? "font-semibold text-up" : "text-bone"}>
                        {bloodOffset === 0
                          ? row.bloodChannel === "logs"
                            ? "0.0 ms"
                            : `0.0 ms · ${row.bloodChannel}`
                          : `+${bloodOffset.toFixed(1)} ms`}
                      </span>
                    </div>
                    <div className="mt-1 h-[4px] w-full overflow-hidden rounded-[2px] bg-white/[0.06]">
                      <div
                        style={{ width: `${bloodBarW}%` }}
                        className={`h-full rounded-[2px] ${
                          bloodOffset === 0 ? "bg-up/90" : "bg-blood"
                        }`}
                      />
                    </div>
                  </div>

                  {/* Competitor Track Bar */}
                  <div className="mt-1.5 sm:mt-0">
                    <div className="flex items-baseline justify-between gap-2 text-[12px]">
                      <span className="truncate text-white/55 sm:hidden">{displayCompShort}</span>
                      <span
                        className={
                          peerOffset === 0 ? "font-semibold text-[#fbbf24]" : "text-white/80"
                        }
                      >
                        {peerOffset === 0 ? "0.0 ms" : `+${peerOffset.toFixed(1)} ms`}
                      </span>
                    </div>
                    <div className="mt-1 h-[4px] w-full overflow-hidden rounded-[2px] bg-white/[0.06]">
                      <div
                        style={{ width: `${peerBarW}%` }}
                        className="h-full rounded-[2px] bg-white/35"
                      />
                    </div>
                  </div>

                  {/* Desktop Signed Delta */}
                  <span className={`hidden text-right sm:block ${deltaTone}`}>
                    {formatSignedLead(row.deltaMs)}
                  </span>
                </li>
              );
            })}
          </ul>
        ) : (
          <div className="px-4 py-10 text-center font-mono text-[12.5px] text-white/55">
            {racing
              ? `Both sockets open on ${activeFilter.label} — matching identical mainnet signatures as they arrive…`
              : "Click Start Live Race to stream both WebSockets head-to-head and export a 2400x1350 proof card."}
          </div>
        )}

        {/* 5. Honest Geographic & Methodology Transparency Footer */}
        <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-1.5 border-t border-white/10 bg-white/[0.02] px-4 py-2.5 text-[12px] leading-relaxed text-white/55">
          <p className="min-w-0 flex-1">
            <span className="font-mono font-semibold text-white/75">Geography &amp; Fairness:</span>{" "}
            Blood ingests shreds in <span className="font-mono text-bone">EU Amsterdam</span>. Active
            EU slot leaders favor Blood, while US West or Tokyo leaders can narrow or flip individual
            slots against regionally closer competitor edges. Blood sends the signatures of a block as
            soon as our node has it, the other rail sends the logs of each transaction (
            <span className="font-mono text-white/75">logsSubscribe</span>, processed). Logs are the larger
            stream: on a busy program a part of the lead is their size.
          </p>
          <Link
            href="/shreds"
            className="inline-flex shrink-0 items-center gap-1 font-mono text-[12px] text-accent transition-colors hover:text-white"
          >
            <span>ShredStream gRPC</span>
            <ArrowUpRight size={12} weight="bold" aria-hidden />
          </Link>
        </div>
      </ExplorerSection>
    </div>
  );
}
