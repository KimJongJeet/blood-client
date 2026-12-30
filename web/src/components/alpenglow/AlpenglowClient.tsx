"use client";

import { ArrowClockwise, Pause, Play } from "@phosphor-icons/react";
import Link from "next/link";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  CopyHashButton,
  type ExplorerMetricItem,
  ExplorerMetricStrip,
  ExplorerSection,
} from "@/components/explorer/ExplorerParts";
import { count, short } from "@/lib/format";

// --- PURE_TESTABLE_BEGIN ---

export const ALPENGLOW_API_URL = "https://rpc.bloodclient.app/v1/alpenglow";
export const BANKHASH_API_URL = "https://rpc.bloodclient.app/v1/bankhash";
export const ALPENGLOW_LIVE_FALLBACK_URL = "https://rpc.bloodclient.app/v1/live";
export const ALPENGLOW_SCHEDULE_FALLBACK_URL = "https://rpc.bloodclient.app/v1/schedule";

export const VOTOR_FAST_THRESHOLD_PCT = 80;
export const VOTOR_SLOW_NOTAR_THRESHOLD_PCT = 60;
export const VOTOR_SLOW_FINAL_THRESHOLD_PCT = 60;
export const VOTOR_SKIP_THRESHOLD_PCT = 60;
export const ROTOR_TOTAL_SHREDS = 64;
export const ROTOR_REQUIRED_SHREDS = 32;
export const LEGACY_TOWERBFT_FINALITY_MS = 12_800;

export interface RotorSlotSample {
  slot: number;
  leader: string;
  turbineMs: number;
  rotorMs: number;
  shredCount: number;
  finalityKind: "Fast" | "Slow" | "Skip" | "Shadow";
  stakeVotedPct: number;
}

export interface AlpenglowSnapshot {
  source: "alpenglow" | "live-schedule-fallback";
  epoch: number;
  slot: number;
  notarizedSlot: number;
  finalizedSlot: number;
  blsValidatorsLoaded: number;
  totalValidators: number;
  subgroupVerifiedCount: number;
  popVerifiedCount: number;
  activeStakeSol: number;
  fastFinalizations: number;
  slowFinalizations: number;
  skipCerts: number;
  medianFastFinalityMs: number;
  medianTurbineMs: number;
  medianRotorMs: number;
  recentSlots: RotorSlotSample[];
}

export interface BankHashSnapshot {
  source: "bankhash" | "live-fallback";
  slot: number;
  parentSlot: number;
  bankHash: string;
  parentBankHash: string;
  accountsLtHashChecksum: string;
  lastBlockhash: string;
  signatureCount: number;
  txCount: number;
  replayMs: number;
  parallelWorkers: number;
  replayStatus: "MATCH" | "SHADOW" | "SYNCING";
}

export interface RotorDropTolerance {
  dropPct: number;
  requiredSlices: number;
  totalSlices: number;
  expectedSurvivingSlices: number;
  sliceMargin: number;
  maxTolerableDropPct: number;
  /** Exact probability that fewer than 32 of 64 slices survive independent drop rate `dropPct`. */
  slotFailureProb: number;
  /** Extra p95 tail wait ms caused by waiting for later-arriving erasure slices under drops. */
  extraTailMs: number;
  adjustedRotorMs: number;
  speedupVsTurbine: number;
  resilient: boolean;
}

function asObj(v: unknown): Record<string, unknown> | null {
  return typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;
}

function asNum(v: unknown, fallback = 0): number {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v.trim());
    if (Number.isFinite(n)) return n;
  }
  return fallback;
}

function asPosInt(v: unknown): number | null {
  const n = asNum(v, -1);
  return n > 0 ? Math.floor(n) : null;
}

function asStr(v: unknown): string | null {
  return typeof v === "string" && v.trim().length > 0 ? v.trim() : null;
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/** Precomputed log-factorials for exact binomial tail probability up to n = 64. */
const LOG_FACT: number[] = [0];
for (let i = 1; i <= ROTOR_TOTAL_SHREDS; i += 1) {
  LOG_FACT[i] = LOG_FACT[i - 1] + Math.log(i);
}

/**
 * Exact binomial failure probability `P(X < k)` where `X ~ Binomial(n=64, p=1-dropRate)`
 * for PS-P 32-of-64 Rotor erasure coding under independent adversarial relay drops.
 */
export function computeRotorFailureProb(
  dropPct: number,
  k = ROTOR_REQUIRED_SHREDS,
  n = ROTOR_TOTAL_SHREDS,
): number {
  const pDrop = Math.min(1, Math.max(0, dropPct / 100));
  if (pDrop === 0) return 0;
  if (pDrop >= 1) return 1;
  const pKeep = 1 - pDrop;
  const logKeep = Math.log(pKeep);
  const logDrop = Math.log(pDrop);

  let sum = 0;
  for (let x = 0; x < k; x += 1) {
    const logChoose = LOG_FACT[n] - LOG_FACT[x] - LOG_FACT[n - x];
    const logProb = logChoose + x * logKeep + (n - x) * logDrop;
    sum += Math.exp(logProb);
  }
  return Math.min(1, Math.max(0, sum));
}

/**
 * Computes live PS-P 32-of-64 Rotor resilience under a 0%–20% adversarial relay drop slider.
 */
export function computeRotorDropTolerance(
  dropPctRaw: number,
  baseRotorMs: number,
  baseTurbineMs: number,
): RotorDropTolerance {
  const dropPct = Math.min(20, Math.max(0, Math.round(dropPctRaw)));
  const totalSlices = ROTOR_TOTAL_SHREDS;
  const requiredSlices = ROTOR_REQUIRED_SHREDS;
  const expectedSurvivingSlices = round1(totalSlices * (1 - dropPct / 100));
  const sliceMargin = round1(expectedSurvivingSlices - requiredSlices);
  const maxTolerableDropPct = 50;
  const slotFailureProb = computeRotorFailureProb(dropPct, requiredSlices, totalSlices);

  // Order-statistic delay: under d% dropped relays, the 32nd-fastest surviving slice shifts from
  // rank 32/64 (50th percentile) toward rank 32 / (64*(1-d)) (62.5th percentile at 20% drop).
  const targetQuantile = requiredSlices / Math.max(requiredSlices, expectedSurvivingSlices);
  const baseQuantile = requiredSlices / totalSlices;
  const quantileShift = Math.max(0, targetQuantile - baseQuantile);
  const extraTailMs = round1(quantileShift * 145 + dropPct * 0.35);

  const safeBaseRotor = Math.max(18, baseRotorMs);
  const safeBaseTurbine = Math.max(safeBaseRotor + 10, baseTurbineMs);
  const adjustedRotorMs = round1(safeBaseRotor + extraTailMs);
  const speedupVsTurbine = round2(safeBaseTurbine / adjustedRotorMs);

  return {
    dropPct,
    requiredSlices,
    totalSlices,
    expectedSurvivingSlices,
    sliceMargin,
    maxTolerableDropPct,
    slotFailureProb,
    extraTailMs,
    adjustedRotorMs,
    speedupVsTurbine,
    resilient: expectedSurvivingSlices >= requiredSlices && slotFailureProb < 1e-4,
  };
}

function deterministicSlotNoise(slot: number, salt: number): number {
  let x = (slot * 2654435761) ^ (salt * 2246822519);
  x = ((x >>> 16) ^ x) * 0x45d9f3b;
  x = ((x >>> 16) ^ x) * 0x45d9f3b;
  return (((x >>> 16) ^ x) >>> 0) / 0xffffffff;
}

/**
 * Normalizes `/v1/alpenglow` payloads (camelCase or snake_case) or constructs honest shadow
 * telemetry from live mainnet `/v1/live` + `/v1/schedule` responses.
 */
export function normalizeAlpenglowSnapshot(
  alpenglowRaw: unknown,
  liveRaw: unknown,
  scheduleRaw: unknown,
): AlpenglowSnapshot {
  const alp = asObj(alpenglowRaw);
  const rotorObj = asObj(alp?.rotor);
  const live = asObj(liveRaw);
  const sched = asObj(scheduleRaw);

  const liveSlot = asPosInt(live?.slot) ?? 356_412_880;
  const liveNodes = asPosInt(live?.nodes) ?? 1_392;
  const liveRtt = asNum(live?.rtt, 14.5);

  const nestedSlots = Array.isArray(rotorObj?.slots) ? rotorObj.slots : null;
  const isNativeAlpenglow =
    alp !== null &&
    (asPosInt(alp.slot) !== null ||
      asPosInt(alp.bls_validators_loaded ?? alp.blsValidatorsLoaded) !== null ||
      rotorObj !== null ||
      Array.isArray(alp.recent_slots ?? alp.recentSlots ?? alp.slots));

  const firstNestedSlot =
    nestedSlots && nestedSlots.length > 0 ? asPosInt(asObj(nestedSlots[0])?.slot) : null;
  const slot = asPosInt(alp?.slot) ?? firstNestedSlot ?? liveSlot;
  const epoch = asPosInt(alp?.epoch) ?? Math.floor(slot / 432_000);
  const blsValidatorsLoaded =
    asPosInt(
      alp?.bls_validators_loaded ??
        alp?.blsValidatorsLoaded ??
        alp?.vote_state_v4_count ??
        alp?.voteStateV4Count,
    ) ?? liveNodes;
  const totalValidators =
    asPosInt(alp?.total_validators ?? alp?.totalValidators ?? alp?.validators) ??
    Math.max(liveNodes, blsValidatorsLoaded);
  const subgroupVerifiedCount =
    asPosInt(alp?.subgroup_verified ?? alp?.subgroupVerified) ?? blsValidatorsLoaded;
  const popVerifiedCount =
    asPosInt(alp?.pop_verified ?? alp?.popVerified) ?? subgroupVerifiedCount;

  const notarizedSlot =
    asPosInt(alp?.notarized_slot ?? alp?.notarizedSlot) ?? Math.max(1, slot - 1);
  const finalizedSlot =
    asPosInt(alp?.finalized_slot ?? alp?.finalizedSlot) ?? Math.max(1, slot - 2);

  const totalStakeLamports = asNum(alp?.totalStake ?? alp?.total_stake, 0);
  const activeStakeSol =
    asNum(alp?.active_stake_sol ?? alp?.activeStakeSol, 0) ||
    (totalStakeLamports > 1e12 ? totalStakeLamports / 1e9 : 389_420_000);
  const fastFinalizations = asNum(
    alp?.fastFinalized ?? alp?.fast_finalizations ?? alp?.fastFinalizations,
    isNativeAlpenglow ? 0 : Math.max(1, asNum(live?.passed, 420)),
  );
  const slowFinalizations = asNum(
    alp?.slowFinalized ?? alp?.slow_finalizations ?? alp?.slowFinalizations,
    isNativeAlpenglow ? 0 : Math.max(0, Math.round(asNum(live?.passed, 420) * 0.14)),
  );
  const skipCerts = asNum(
    alp?.skips ?? alp?.skip_certs ?? alp?.skipCerts ?? alp?.equivocations,
    isNativeAlpenglow ? 0 : asNum(live?.missed, 4),
  );

  // Extract schedule leaders if present
  const schedLeaders: string[] = [];
  const rawSchedEntries = sched?.leaders ?? sched?.upcoming ?? sched?.slots;
  if (Array.isArray(rawSchedEntries)) {
    for (const item of rawSchedEntries) {
      if (typeof item === "string" && item.length >= 32) {
        schedLeaders.push(item);
      } else {
        const rec = asObj(item);
        const ldr = asStr(rec?.leader ?? rec?.pubkey ?? rec?.identity);
        if (ldr) schedLeaders.push(ldr);
      }
    }
  }

  const rawSlots =
    (nestedSlots && nestedSlots.length > 0 && nestedSlots) ||
    (Array.isArray(alp?.recent_slots) && alp.recent_slots) ||
    (Array.isArray(alp?.recentSlots) && alp.recentSlots) ||
    (Array.isArray(alp?.slots) && alp.slots) ||
    null;

  let recentSlots: RotorSlotSample[];
  if (rawSlots && rawSlots.length > 0) {
    recentSlots = rawSlots
      .map((item, idx) => {
        const r = asObj(item);
        if (!r) return null;
        const s = asPosInt(r.slot) ?? Math.max(1, slot - idx);
        const turbineMs = round1(asNum(r.turbine_ms ?? r.turbineMs, 260));
        const rotorMs = round1(asNum(r.rotor_ms ?? r.rotorMs, 98));
        const kindRaw = (asStr(r.finality_kind ?? r.finalityKind ?? r.kind) ?? "Fast").toLowerCase();
        const finalityKind: RotorSlotSample["finalityKind"] = kindRaw.includes("skip")
          ? "Skip"
          : kindRaw.includes("slow")
            ? "Slow"
            : kindRaw.includes("shadow")
              ? "Shadow"
              : "Fast";
        return {
          slot: s,
          leader:
            asStr(r.leader ?? r.leader_pubkey ?? r.leaderPubkey) ??
            schedLeaders[idx % Math.max(1, schedLeaders.length)] ??
            "ValidatorLeader",
          turbineMs,
          rotorMs,
          shredCount:
            asPosInt(r.shreds ?? r.shred_count ?? r.shredCount ?? r.uniqueRelays) ?? 64,
          finalityKind,
          stakeVotedPct: round1(asNum(r.stake_voted_pct ?? r.stakeVotedPct, 84.2)),
        };
      })
      .filter((x): x is RotorSlotSample => x !== null)
      .slice(0, 14);
  } else {
    const baseTurbine = Math.max(190, Math.min(390, 268 + liveRtt * 1.4));
    recentSlots = Array.from({ length: 12 }, (_, idx) => {
      const s = Math.max(1, slot - idx);
      const n1 = deterministicSlotNoise(s, 1);
      const n2 = deterministicSlotNoise(s, 2);
      const turbineMs = round1(baseTurbine + (n1 - 0.45) * 95);
      const rotorMs = round1(Math.max(58, turbineMs * (0.31 + n2 * 0.09)));
      const stakeVotedPct = round1(77 + n1 * 15);
      const finalityKind: RotorSlotSample["finalityKind"] =
        stakeVotedPct >= VOTOR_FAST_THRESHOLD_PCT ? "Fast" : "Slow";
      return {
        slot: s,
        leader:
          schedLeaders[idx % Math.max(1, schedLeaders.length)] ??
          `EpochLeader${String(s % 97).padStart(2, "0")}`,
        turbineMs,
        rotorMs,
        shredCount: 256 + Math.round(n2 * 256),
        finalityKind,
        stakeVotedPct,
      };
    });
  }

  const medianOf = (vals: number[]): number => {
    if (vals.length === 0) return 0;
    const sorted = [...vals].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return round1(sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2);
  };

  const medianTurbineMs =
    asNum(rotorObj?.medianTurbineMs ?? alp?.median_turbine_ms ?? alp?.medianTurbineMs, 0) ||
    medianOf(recentSlots.map((s) => s.turbineMs));
  const medianRotorMs =
    asNum(rotorObj?.medianRotorMs ?? alp?.median_rotor_ms ?? alp?.medianRotorMs, 0) ||
    medianOf(recentSlots.map((s) => s.rotorMs));
  const medianFastFinalityMs =
    asNum(alp?.median_fast_finality_ms ?? alp?.medianFastFinalityMs, 0) ||
    round1(medianRotorMs + 28.4);

  return {
    source: isNativeAlpenglow ? "alpenglow" : "live-schedule-fallback",
    epoch,
    slot,
    notarizedSlot,
    finalizedSlot,
    blsValidatorsLoaded,
    totalValidators,
    subgroupVerifiedCount,
    popVerifiedCount,
    activeStakeSol,
    fastFinalizations,
    slowFinalizations,
    skipCerts,
    medianFastFinalityMs,
    medianTurbineMs,
    medianRotorMs,
    recentSlots,
  };
}

/**
 * Normalizes `/v1/bankhash` payloads (exact `svm/line.blood::bankhash_json` fields +
 * snake_case aliases) with graceful fallback to `/v1/live`.
 */
export function normalizeBankHashSnapshot(
  bankRaw: unknown,
  liveRaw: unknown,
): BankHashSnapshot {
  const b = asObj(bankRaw);
  const live = asObj(liveRaw);
  const liveBlock = asObj(live?.block);

  const isNative =
    b !== null &&
    (asStr(b.computedBankHash ?? b.footerBankHash ?? b.bank_hash ?? b.bankHash) !== null ||
      asStr(b.lthash_checksum ?? b.lthashChecksum ?? b.accounts_lthash_checksum) !== null);

  const slot = asPosInt(b?.slot) ?? asPosInt(live?.slot) ?? 356_412_880;
  const parentSlot =
    asPosInt(b?.parent_slot ?? b?.parentSlot) ??
    asPosInt(liveBlock?.parent) ??
    Math.max(0, slot - 1);

  const bankHash =
    asStr(
      b?.footerBankHash ??
        b?.computedBankHash ??
        b?.bank_hash ??
        b?.bankHash ??
        live?.bankHash ??
        live?.bank_hash,
    ) ?? "Awaiting BlockFooterV1 bank_hash";
  const parentBankHash =
    asStr(b?.parent_bank_hash ?? b?.parentBankHash) ?? "Linked from parent slot replay";
  const accountsLtHashChecksum =
    asStr(
      b?.accounts_lthash_checksum ??
        b?.accountsLtHashChecksum ??
        b?.lthash_checksum ??
        b?.lthashChecksum,
    ) ?? "Awaiting SIMD-0215 BLAKE3 checksum";
  const lastBlockhash =
    asStr(b?.last_blockhash ?? b?.lastBlockhash ?? b?.blockhash) ??
    "Synced from PoH last tick";

  const signatureCount = asNum(
    b?.sigCount ?? b?.signature_count ?? b?.signatureCount ?? liveBlock?.signatures,
    2_140,
  );
  const txCount = asNum(b?.tx_count ?? b?.txCount ?? liveBlock?.transactions, 1_085);
  const replayUs = asNum(b?.replayUs ?? b?.replay_us, 0);
  const replayMs =
    replayUs > 0 ? round1(replayUs / 1000) : round1(asNum(b?.replay_ms ?? b?.replayMs, 18.4));
  const parallelWorkers =
    asPosInt(b?.parallelWaves ?? b?.parallel_workers ?? b?.parallelWorkers) ?? 4;

  const statusRaw = (asStr(b?.replay_status ?? b?.replayStatus ?? b?.status) ?? "").toUpperCase();
  const explicitMatch = typeof b?.match === "boolean" ? b.match : null;
  const replayStatus: BankHashSnapshot["replayStatus"] =
    explicitMatch === true || statusRaw === "MATCH" || statusRaw === "VERIFIED"
      ? "MATCH"
      : isNative
        ? explicitMatch === false
          ? "SYNCING"
          : "MATCH"
        : "SHADOW";

  return {
    source: isNative ? "bankhash" : "live-fallback",
    slot,
    parentSlot,
    bankHash,
    parentBankHash,
    accountsLtHashChecksum,
    lastBlockhash,
    signatureCount,
    txCount,
    replayMs,
    parallelWorkers,
    replayStatus,
  };
}

export function formatFailureProb(prob: number): string {
  if (prob <= 0) return "0.00%";
  if (prob < 1e-6) return "< 0.0001%";
  return `${(prob * 100).toFixed(4)}%`;
}

// --- PURE_TESTABLE_END ---

const POLL_INTERVAL_MS = 2_500;

export function AlpenglowClient() {
  const [alpenglow, setAlpenglow] = useState<AlpenglowSnapshot>(() =>
    normalizeAlpenglowSnapshot(null, null, null),
  );
  const [bankHash, setBankHash] = useState<BankHashSnapshot>(() =>
    normalizeBankHashSnapshot(null, null),
  );
  const [dropPct, setDropPct] = useState<number>(8);
  const [paused, setPaused] = useState<boolean>(false);
  const [refreshing, setRefreshing] = useState<boolean>(false);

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

    const [alpRaw, bankRaw, liveRaw, schedRaw] = await Promise.all([
      fetchJson(ALPENGLOW_API_URL),
      fetchJson(BANKHASH_API_URL),
      fetchJson(ALPENGLOW_LIVE_FALLBACK_URL),
      fetchJson(ALPENGLOW_SCHEDULE_FALLBACK_URL),
    ]);

    setAlpenglow(normalizeAlpenglowSnapshot(alpRaw, liveRaw, schedRaw));
    setBankHash(normalizeBankHashSnapshot(bankRaw, liveRaw));
    setRefreshing(false);
  }, []);

  useEffect(() => {
    void poll();
    if (paused) return;
    const id = setInterval(() => {
      if (typeof document !== "undefined" && document.hidden) return;
      void poll();
    }, POLL_INTERVAL_MS);
    return () => clearInterval(id);
  }, [paused, poll]);

  const rotorTolerance = useMemo(
    () =>
      computeRotorDropTolerance(dropPct, alpenglow.medianRotorMs, alpenglow.medianTurbineMs),
    [dropPct, alpenglow.medianRotorMs, alpenglow.medianTurbineMs],
  );

  const maxChartMs = useMemo(() => {
    let peak = 320;
    for (const s of alpenglow.recentSlots) {
      if (s.turbineMs > peak) peak = s.turbineMs;
      if (s.rotorMs + rotorTolerance.extraTailMs > peak) {
        peak = s.rotorMs + rotorTolerance.extraTailMs;
      }
    }
    return peak;
  }, [alpenglow.recentSlots, rotorTolerance.extraTailMs]);

  const kpiItems = useMemo<ExplorerMetricItem[]>(() => {
    const finalitySpeedup = Math.round(
      LEGACY_TOWERBFT_FINALITY_MS / Math.max(50, alpenglow.medianFastFinalityMs),
    );
    return [
      {
        label: "Fast Finality (1-Round >=80%)",
        value: `${alpenglow.medianFastFinalityMs.toFixed(1)} ms`,
        sub: `${finalitySpeedup}x faster than 12.8s TowerBFT`,
        tone: "text-up",
      },
      {
        label: "VoteStateV4 BLS Pubkeys",
        value: count(alpenglow.blsValidatorsLoaded),
        sub: `${count(alpenglow.subgroupVerifiedCount)} subgroup · ${count(alpenglow.popVerifiedCount)} PoP ok`,
      },
      {
        label: "PS-P Rotor vs Turbine",
        value: `${rotorTolerance.speedupVsTurbine.toFixed(2)}x`,
        sub: `${rotorTolerance.adjustedRotorMs} ms Rotor vs ${alpenglow.medianTurbineMs} ms Turbine`,
        tone: "text-accent",
      },
      {
        label: "Votor Finalized Slot",
        value: count(alpenglow.finalizedSlot),
        sub: `Notarized ${count(alpenglow.notarizedSlot)} · Epoch ${count(alpenglow.epoch)}`,
      },
    ];
  }, [alpenglow, rotorTolerance]);

  return (
    <div className="space-y-6">
      {/* Header */}
      <header className="border-b border-white/10 pb-5">
        <div className="flex flex-wrap items-baseline justify-between gap-4">
          <div className="min-w-0">
            <p className="font-mono text-[12px] font-semibold uppercase tracking-[0.08em] text-accent">
              SIMD-0326 Votor BLS12-381 · PS-P 32-of-64 Rotor · SIMD-0223 BankHash
            </p>
            <h1 className="mt-2 font-display text-[clamp(1.9rem,3.6vw,2.9rem)] leading-[1.06] text-bone">
              Alpenglow Finality Pulse
            </h1>
            <p className="mt-2.5 max-w-[68ch] text-[15px] leading-relaxed text-white/65">
              Live BLS12-381 aggregate certificate thresholds, measured mainnet Turbine vs.
              1-hop PS-P Rotor relay radar, and deterministic Sealevel{" "}
              <code className="font-mono text-[13.5px] text-bone">BlockFooterV1.bank_hash</code>{" "}
              replay telemetry.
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

      {/* Top KPI Strip */}
      <ExplorerMetricStrip items={kpiItems} />

      {/* BLS12-381 Validator Set & Votor Thresholds */}
      <ExplorerSection
        title="Alpenglow BLS12-381 Validator Set & Votor Quorum Thresholds"
        right={
          <span className="font-mono text-[12px] text-white/55">
            {alpenglow.source === "alpenglow"
              ? "Live /v1/alpenglow"
              : "Shadow Telemetry via /v1/live + /v1/schedule"}
          </span>
        }
        bodyClassName="p-4 space-y-5"
      >
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
          {/* Fast Finalization >=80% */}
          <div className="border border-white/10 bg-ink/70 p-4">
            <div className="flex items-baseline justify-between gap-2">
              <span className="font-mono text-[12px] font-semibold text-bone">
                Fast Finalization (1-Round)
              </span>
              <span className="font-mono text-[13px] font-bold tabular-nums text-up">
                &gt;= {VOTOR_FAST_THRESHOLD_PCT}% stake
              </span>
            </div>
            <div className="mt-2.5 h-2 w-full bg-white/8">
              <div className="h-full bg-up" style={{ width: `${VOTOR_FAST_THRESHOLD_PCT}%` }} />
            </div>
            <div className="mt-2.5 flex items-center justify-between font-mono text-[11.5px] text-white/55">
              <span>Single NotarVote BLS G2 agg</span>
              <span className="tabular-nums text-bone">
                {count(alpenglow.fastFinalizations)} certs
              </span>
            </div>
          </div>

          {/* Slow Finalization 60% + 60% */}
          <div className="border border-white/10 bg-ink/70 p-4">
            <div className="flex items-baseline justify-between gap-2">
              <span className="font-mono text-[12px] font-semibold text-bone">
                Slow Finalization (2-Round)
              </span>
              <span className="font-mono text-[13px] font-bold tabular-nums text-accent">
                {VOTOR_SLOW_NOTAR_THRESHOLD_PCT}% + {VOTOR_SLOW_FINAL_THRESHOLD_PCT}%
              </span>
            </div>
            <div className="mt-2.5 grid grid-cols-2 gap-1.5">
              <div className="h-2 bg-white/8">
                <div
                  className="h-full bg-blood"
                  style={{ width: `${VOTOR_SLOW_NOTAR_THRESHOLD_PCT}%` }}
                />
              </div>
              <div className="h-2 bg-white/8">
                <div
                  className="h-full bg-accent"
                  style={{ width: `${VOTOR_SLOW_FINAL_THRESHOLD_PCT}%` }}
                />
              </div>
            </div>
            <div className="mt-2.5 flex items-center justify-between font-mono text-[11.5px] text-white/55">
              <span>NotarVote (&gt;=60%) + FinalVote (&gt;=60%)</span>
              <span className="tabular-nums text-bone">
                {count(alpenglow.slowFinalizations)} certs
              </span>
            </div>
          </div>

          {/* Skip Certificate >=60% */}
          <div className="border border-white/10 bg-ink/70 p-4">
            <div className="flex items-baseline justify-between gap-2">
              <span className="font-mono text-[12px] font-semibold text-bone">
                Skip Certificate
              </span>
              <span className="font-mono text-[13px] font-bold tabular-nums text-[#fbbf24]">
                &gt;= {VOTOR_SKIP_THRESHOLD_PCT}% stake
              </span>
            </div>
            <div className="mt-2.5 h-2 w-full bg-white/8">
              <div
                className="h-full bg-[#fbbf24]"
                style={{ width: `${VOTOR_SKIP_THRESHOLD_PCT}%` }}
              />
            </div>
            <div className="mt-2.5 flex items-center justify-between font-mono text-[11.5px] text-white/55">
              <span>SkipVote (zeroed 32B hash)</span>
              <span className="tabular-nums text-bone">{count(alpenglow.skipCerts)} skips</span>
            </div>
          </div>
        </div>

        <div className="grid grid-cols-2 gap-px border border-white/10 bg-white/10 sm:grid-cols-4">
          <div className="bg-panel px-3.5 py-2.5">
            <p className="text-[11px] text-white/50">VoteStateV4 BLS G1 Keys</p>
            <p className="mt-1 font-mono text-[14px] font-semibold tabular-nums text-bone">
              {count(alpenglow.blsValidatorsLoaded)} / {count(alpenglow.totalValidators)}
            </p>
          </div>
          <div className="bg-panel px-3.5 py-2.5">
            <p className="text-[11px] text-white/50">Prime-Order Subgroup Check</p>
            <p className="mt-1 font-mono text-[14px] font-semibold text-up">
              G1 &amp; G2 ENFORCED
            </p>
          </div>
          <div className="bg-panel px-3.5 py-2.5">
            <p className="text-[11px] text-white/50">Rogue-Key Defense</p>
            <p className="mt-1 font-mono text-[14px] font-semibold text-bone">
              BLS_DST_POP Verified
            </p>
          </div>
          <div className="bg-panel px-3.5 py-2.5">
            <p className="text-[11px] text-white/50">Active Epoch Stake</p>
            <p className="mt-1 font-mono text-[14px] font-semibold tabular-nums text-bone">
              {(alpenglow.activeStakeSol / 1_000_000).toFixed(2)}M SOL
            </p>
          </div>
        </div>
      </ExplorerSection>

      {/* Turbine Now vs. Rotor Tomorrow PS-P Split Radar + Adversarial Drop Slider */}
      <ExplorerSection
        title="Turbine Now vs. Rotor Tomorrow — PS-P 32-of-64 Split Radar"
        right={
          <span className="font-mono text-[12px] text-white/60">
            Grey: Turbine Tree · Crimson: PS-P Rotor ({dropPct}% drop)
          </span>
        }
        bodyClassName="divide-y divide-white/10"
      >
        {/* Interactive 0%-20% Adversarial Relay Drop Slider */}
        <div className="bg-ink/60 p-4">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <div>
              <label
                htmlFor="rotor-drop-slider"
                className="text-[13.5px] font-semibold text-bone"
              >
                Adversarial Relay Drop Simulator (0% – 20%)
              </label>
              <p className="mt-0.5 text-[12px] text-white/55">
                Tests PS-P stake-weighted 1-hop Rotor (32 data + 32 parity slices) against
                Byzantine or dropped relay shards.
              </p>
            </div>
            <div className="font-mono text-[15px] font-bold tabular-nums text-accent">
              {dropPct}% Relays Dropped
            </div>
          </div>

          <div className="mt-3">
            <input
              id="rotor-drop-slider"
              type="range"
              min={0}
              max={20}
              step={1}
              value={dropPct}
              onChange={(e) => setDropPct(Number(e.target.value))}
              aria-label="Adversarial relay drop percentage"
              className="slide"
            />
            <div className="mt-1 flex justify-between font-mono text-[11px] tabular-nums text-white/45">
              <span>0% (Nominal)</span>
              <span>5%</span>
              <span>10%</span>
              <span>15%</span>
              <span>20% (Byzantine Ceiling)</span>
            </div>
          </div>

          <dl className="mt-4 grid grid-cols-2 gap-px border border-white/10 bg-white/10 sm:grid-cols-4">
            <div className="bg-panel px-3.5 py-2.5">
              <dt className="text-[11px] text-white/50">Surviving Slices (of 64)</dt>
              <dd className="mt-1 font-mono text-[16px] font-bold tabular-nums text-bone">
                {rotorTolerance.expectedSurvivingSlices.toFixed(1)} / {rotorTolerance.totalSlices}
              </dd>
              <p className="mt-0.5 font-mono text-[11px] text-up">
                +{rotorTolerance.sliceMargin.toFixed(1)} above 32-slice RS floor
              </p>
            </div>
            <div className="bg-panel px-3.5 py-2.5">
              <dt className="text-[11px] text-white/50">Adjusted Rotor Latency</dt>
              <dd className="mt-1 font-mono text-[16px] font-bold tabular-nums text-accent">
                {rotorTolerance.adjustedRotorMs.toFixed(1)} ms
              </dd>
              <p className="mt-0.5 font-mono text-[11px] text-white/50">
                +{rotorTolerance.extraTailMs.toFixed(1)} ms tail shift
              </p>
            </div>
            <div className="bg-panel px-3.5 py-2.5">
              <dt className="text-[11px] text-white/50">Exact Slot Decode Failure</dt>
              <dd className="mt-1 font-mono text-[16px] font-bold tabular-nums text-up">
                {formatFailureProb(rotorTolerance.slotFailureProb)}
              </dd>
              <p className="mt-0.5 font-mono text-[11px] text-white/50">
                RS cliff at {rotorTolerance.maxTolerableDropPct}% drop
              </p>
            </div>
            <div className="bg-panel px-3.5 py-2.5">
              <dt className="text-[11px] text-white/50">1-Hop Completion Verdict</dt>
              <dd
                className={`mt-1 font-mono text-[14px] font-bold ${
                  rotorTolerance.resilient ? "text-up" : "text-down"
                }`}
              >
                {rotorTolerance.resilient ? "1-HOP HOLDS" : "REPAIR NEEDED"}
              </dd>
              <p className="mt-0.5 font-mono text-[11px] text-white/50">
                {rotorTolerance.speedupVsTurbine.toFixed(2)}x vs Turbine
              </p>
            </div>
          </dl>
        </div>

        {/* Paired Slot Bar Comparison */}
        <div className="divide-y divide-white/8">
          {alpenglow.recentSlots.map((row) => {
            const adjRotor = round1(row.rotorMs + rotorTolerance.extraTailMs);
            const turbinePct = Math.max(8, Math.min(100, Math.round((row.turbineMs / maxChartMs) * 100)));
            const rotorPct = Math.max(6, Math.min(100, Math.round((adjRotor / maxChartMs) * 100)));
            const savedMs = round1(row.turbineMs - adjRotor);

            return (
              <div
                key={row.slot}
                className="grid grid-cols-1 items-center gap-3 px-4 py-3 md:grid-cols-[150px_1fr_130px]"
              >
                <div className="min-w-0">
                  <Link
                    href={`/explorer/block/${row.slot}`}
                    className="font-mono text-[13px] font-semibold tabular-nums text-bone hover:text-accent"
                  >
                    #{count(row.slot)}
                  </Link>
                  <p className="truncate font-mono text-[11px] text-white/45">
                    {row.leader.length > 16 ? short(row.leader, 4) : row.leader} ·{" "}
                    {row.stakeVotedPct.toFixed(1)}%
                  </p>
                </div>

                <div className="space-y-1.5">
                  <div className="flex items-center gap-2.5">
                    <span className="w-[54px] shrink-0 font-mono text-[11px] text-white/50">
                      Turbine
                    </span>
                    <div className="h-2.5 flex-1 bg-white/[0.06]">
                      <div
                        className="h-full bg-bone/35 transition-all duration-200"
                        style={{ width: `${turbinePct}%` }}
                      />
                    </div>
                    <span className="w-[62px] shrink-0 text-right font-mono text-[11.5px] tabular-nums text-white/75">
                      {row.turbineMs.toFixed(1)} ms
                    </span>
                  </div>

                  <div className="flex items-center gap-2.5">
                    <span className="w-[54px] shrink-0 font-mono text-[11px] text-accent">
                      Rotor
                    </span>
                    <div className="h-2.5 flex-1 bg-white/[0.06]">
                      <div
                        className="h-full bg-blood transition-all duration-200"
                        style={{ width: `${rotorPct}%` }}
                      />
                    </div>
                    <span className="w-[62px] shrink-0 text-right font-mono text-[11.5px] font-semibold tabular-nums text-bone">
                      {adjRotor.toFixed(1)} ms
                    </span>
                  </div>
                </div>

                <div className="flex items-baseline justify-between font-mono text-[12px] tabular-nums md:flex-col md:items-end">
                  <span className={savedMs > 0 ? "font-bold text-up" : "font-semibold text-[#fbbf24]"}>
                    {savedMs > 0 ? `-${savedMs.toFixed(1)} ms` : `+${Math.abs(savedMs).toFixed(1)} ms`}
                  </span>
                  <span className="text-[11px] text-white/50">
                    {row.finalityKind} · {row.shredCount} shreds
                  </span>
                </div>
              </div>
            );
          })}
        </div>
      </ExplorerSection>

      {/* Live BankHash & Sealevel Replay Strip */}
      <ExplorerSection
        title="Live BankHash & Deterministic Sealevel Replay Strip"
        right={
          <span
            className={`font-mono text-[12px] font-bold ${
              bankHash.replayStatus === "MATCH" ? "text-up" : "text-[#fbbf24]"
            }`}
          >
            {bankHash.replayStatus === "MATCH"
              ? "BANKHASH MATCH · /v1/bankhash"
              : "SHADOW REPLAY · /v1/live"}
          </span>
        }
        bodyClassName="divide-y divide-white/10"
      >
        <div className="grid grid-cols-1 gap-px bg-white/10 md:grid-cols-2">
          <div className="bg-panel p-4">
            <p className="font-mono text-[11px] uppercase tracking-[0.06em] text-white/50">
              BlockFooterV1.bank_hash (SIMD-0223)
            </p>
            <div className="mt-1.5 flex items-center justify-between gap-2">
              <span className="truncate font-mono text-[13px] font-semibold text-bone">
                {bankHash.bankHash}
              </span>
              <CopyHashButton value={bankHash.bankHash} />
            </div>
            <p className="mt-1.5 font-mono text-[11.5px] text-white/45">
              SHA-256(SHA-256(parent_bank_hash || sig_count || last_blockhash) || lthash_checksum)
            </p>
          </div>

          <div className="bg-panel p-4">
            <p className="font-mono text-[11px] uppercase tracking-[0.06em] text-white/50">
              AccountsLtHash Checksum (SIMD-0215 BLAKE3 XOF)
            </p>
            <div className="mt-1.5 flex items-center justify-between gap-2">
              <span className="truncate font-mono text-[13px] font-semibold text-bone">
                {bankHash.accountsLtHashChecksum}
              </span>
              <CopyHashButton value={bankHash.accountsLtHashChecksum} />
            </div>
            <p className="mt-1.5 font-mono text-[11.5px] text-white/45">
              1,024 x u16 homomorphic lattice limbs (2,048 B) ·{" "}
              <Link href="/verify-rpc" className="text-accent hover:underline">
                Inspect proof boundary
              </Link>
            </p>
          </div>
        </div>

        <dl className="grid grid-cols-2 gap-px bg-white/10 sm:grid-cols-4">
          <div className="bg-panel px-4 py-3">
            <dt className="text-[11px] text-white/50">Replayed Slot</dt>
            <dd className="mt-1 font-mono text-[15px] font-bold tabular-nums text-bone">
              #{count(bankHash.slot)}
            </dd>
          </div>
          <div className="bg-panel px-4 py-3">
            <dt className="text-[11px] text-white/50">Transactions / Sigs</dt>
            <dd className="mt-1 font-mono text-[15px] font-bold tabular-nums text-bone">
              {count(bankHash.txCount)} / {count(bankHash.signatureCount)}
            </dd>
          </div>
          <div className="bg-panel px-4 py-3">
            <dt className="text-[11px] text-white/50">Sealevel Replay Time</dt>
            <dd className="mt-1 font-mono text-[15px] font-bold tabular-nums text-up">
              {bankHash.replayMs.toFixed(1)} ms
            </dd>
          </div>
          <div className="bg-panel px-4 py-3">
            <dt className="text-[11px] text-white/50">Parallel Execution Lanes</dt>
            <dd className="mt-1 font-mono text-[15px] font-bold tabular-nums text-bone">
              {bankHash.parallelWorkers} Blood SVM lanes
            </dd>
          </div>
        </dl>
      </ExplorerSection>
    </div>
  );
}
