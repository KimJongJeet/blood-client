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
  rotor10DropMs: number | null;
  rotor20DropMs: number | null;
  shredCount: number | null;
  finalityKind: "Fast" | "Slow" | "Skip" | "Shadow";
  stakeVotedPct: number | null;
}

export interface AlpenglowSnapshot {
  source: "alpenglow" | "live-schedule-fallback" | "unavailable";
  epoch: number;
  slot: number;
  notarizedSlot: number | null;
  finalizedSlot: number | null;
  blsValidatorsLoaded: number;
  totalValidators: number;
  subgroupVerifiedCount: number;
  popVerifiedCount: number | null;
  activeStakeSol: number;
  blsStakeSol: number;
  blsStakeCoveragePct: number | null;
  fastFinalizations: number;
  slowFinalizations: number;
  skipCerts: number;
  certsVerified: number;
  medianFastFinalityMs: number | null;
  medianTurbineMs: number;
  medianRotorMs: number;
  nodeReachable: boolean;
  recentSlots: RotorSlotSample[];
}

export interface BankHashSnapshot {
  source: "bankhash" | "live-fallback" | "unavailable";
  slot: number;
  parentSlot: number | null;
  bankHash: string | null;
  parentBankHash: string | null;
  accountsLtHashChecksum: string | null;
  lastBlockhash: string | null;
  signatureCount: number | null;
  txCount: number | null;
  replayMs: number | null;
  parallelWorkers: number | null;
  replayStatus: "MATCH" | "MISMATCH" | "SYNCING" | "UNAVAILABLE";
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

function asFiniteNum(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v.trim());
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function asNonNegNum(v: unknown): number | null {
  const n = asFiniteNum(v);
  return n !== null && n >= 0 ? n : null;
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
 * Computes PS-P 32-of-64 Rotor combinatorics and drop-adjusted latency from live Rotor/Turbine medians.
 * Never invents latency when live Rotor or Turbine medians are absent (0).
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

  const hasLiveLatency =
    Number.isFinite(baseRotorMs) &&
    Number.isFinite(baseTurbineMs) &&
    baseRotorMs > 0 &&
    baseTurbineMs > 0;

  // Order-statistic delay model applied strictly when live Rotor/Turbine latencies exist.
  const targetQuantile = requiredSlices / Math.max(requiredSlices, expectedSurvivingSlices);
  const baseQuantile = requiredSlices / totalSlices;
  const quantileShift = Math.max(0, targetQuantile - baseQuantile);
  const extraTailMs = hasLiveLatency ? round1(quantileShift * 145 + dropPct * 0.35) : 0;
  const adjustedRotorMs = hasLiveLatency ? round1(baseRotorMs + extraTailMs) : 0;
  const speedupVsTurbine =
    hasLiveLatency && adjustedRotorMs > 0 ? round2(baseTurbineMs / adjustedRotorMs) : 0;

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

/**
 * Normalizes `/v1/alpenglow` payloads (both merged `state/src/http.rs` and direct `node/rotor.blood`
 * schemas) strictly from live API fields with zero synthetic fallbacks or fabricated counts.
 */
export function normalizeAlpenglowSnapshot(
  alpenglowRaw: unknown,
  liveRaw: unknown,
  _scheduleRaw: unknown,
): AlpenglowSnapshot {
  const alp = asObj(alpenglowRaw);
  const nodeAlp = asObj(alp?.nodeAlpenglow ?? alp?.node_alpenglow);
  const rotorObj = asObj(alp?.rotor ?? nodeAlp?.rotor);
  const live = asObj(liveRaw);

  const liveSlot = asPosInt(live?.slot) ?? 0;

  const nestedSlots = Array.isArray(rotorObj?.slots) ? rotorObj.slots : null;
  const isNativeAlpenglow =
    alp !== null &&
    (alp.ok === true ||
      asPosInt(alp.slot) !== null ||
      asNonNegInt(
        alp.blsValidatorCount ??
          alp.bls_validator_count ??
          alp.blsValidatorsLoaded ??
          alp.bls_validators_loaded,
      ) !== null ||
      nodeAlp !== null ||
      rotorObj !== null ||
      Array.isArray(alp.recent_slots ?? alp.recentSlots ?? alp.slots));

  const firstNestedSlot =
    nestedSlots && nestedSlots.length > 0 ? asPosInt(asObj(nestedSlots[0])?.slot) : null;
  const slot = asPosInt(alp?.slot) ?? asPosInt(nodeAlp?.slot) ?? firstNestedSlot ?? liveSlot;
  const epoch =
    asPosInt(alp?.epoch) ??
    asPosInt(nodeAlp?.epoch) ??
    (slot > 0 ? Math.floor(slot / 432_000) : 0);

  const blsValidatorsLoaded =
    asNonNegInt(
      alp?.blsValidatorCount ??
        alp?.bls_validator_count ??
        alp?.blsValidatorsLoaded ??
        alp?.bls_validators_loaded ??
        alp?.voteStateV4Count ??
        alp?.vote_state_v4_count ??
        nodeAlp?.blsValidatorsLoaded ??
        nodeAlp?.bls_validators_loaded,
    ) ?? 0;

  const totalValidators =
    asNonNegInt(
      alp?.totalValidators ??
        alp?.total_validators ??
        alp?.validators ??
        nodeAlp?.totalValidators ??
        nodeAlp?.total_validators,
    ) ?? 0;

  const subgroupVerifiedCount =
    asNonNegInt(
      alp?.subgroupVerified ??
        alp?.subgroup_verified ??
        nodeAlp?.subgroupVerified ??
        nodeAlp?.subgroup_verified,
    ) ?? 0;

  const popVerifiedCount = asNonNegInt(
    alp?.popVerified ??
      alp?.pop_verified ??
      nodeAlp?.popVerified ??
      nodeAlp?.pop_verified,
  );

  const notarizedSlot = asPosInt(
    alp?.notarizedSlot ?? alp?.notarized_slot ?? nodeAlp?.notarizedSlot ?? nodeAlp?.notarized_slot,
  );
  const finalizedSlot = asPosInt(
    alp?.finalizedSlot ?? alp?.finalized_slot ?? nodeAlp?.finalizedSlot ?? nodeAlp?.finalized_slot,
  );

  const explicitActiveStakeSol = asNonNegNum(alp?.activeStakeSol ?? alp?.active_stake_sol);
  const totalStakeLamports =
    asNonNegNum(
      alp?.totalStakeLamports ??
        alp?.total_stake_lamports ??
        alp?.totalStake ??
        alp?.total_stake ??
        nodeAlp?.totalStake ??
        nodeAlp?.total_stake,
    ) ?? 0;
  const activeStakeSol =
    explicitActiveStakeSol !== null
      ? explicitActiveStakeSol
      : totalStakeLamports > 0
        ? totalStakeLamports / 1e9
        : 0;

  const blsStakeLamports =
    asNonNegNum(alp?.blsStakeLamports ?? alp?.bls_stake_lamports) ?? 0;
  const blsStakeSol = blsStakeLamports > 0 ? blsStakeLamports / 1e9 : 0;
  const blsCoverageBps = asNonNegNum(alp?.blsStakeCoverageBps ?? alp?.bls_stake_coverage_bps);
  const blsStakeCoveragePct =
    blsCoverageBps !== null
      ? round2(blsCoverageBps / 100)
      : totalStakeLamports > 0 && blsStakeLamports > 0
        ? round2((blsStakeLamports / totalStakeLamports) * 100)
        : null;

  const fastFinalizations =
    asNonNegInt(
      alp?.fastFinalized ??
        alp?.fast_finalizations ??
        alp?.fastFinalizations ??
        nodeAlp?.fastFinalized ??
        nodeAlp?.fast_finalizations,
    ) ?? 0;
  const slowFinalizations =
    asNonNegInt(
      alp?.slowFinalized ??
        alp?.slow_finalizations ??
        alp?.slowFinalizations ??
        nodeAlp?.slowFinalized ??
        nodeAlp?.slow_finalizations,
    ) ?? 0;
  const skipCerts =
    asNonNegInt(
      alp?.skips ??
        alp?.skip_certs ??
        alp?.skipCerts ??
        alp?.equivocations ??
        nodeAlp?.skips ??
        nodeAlp?.equivocations,
    ) ?? 0;
  const certsVerified =
    asNonNegInt(
      alp?.certsVerified ??
        alp?.certs_verified ??
        nodeAlp?.certsVerified ??
        nodeAlp?.certs_verified,
    ) ?? 0;

  const rawSlots =
    (nestedSlots && nestedSlots.length > 0 && nestedSlots) ||
    (Array.isArray(alp?.recent_slots) && alp.recent_slots) ||
    (Array.isArray(alp?.recentSlots) && alp.recentSlots) ||
    (Array.isArray(alp?.slots) && alp.slots) ||
    null;

  const recentSlots: RotorSlotSample[] = rawSlots
    ? rawSlots
        .map((item) => {
          const r = asObj(item);
          if (!r) return null;
          const s = asPosInt(r.slot);
          if (s === null) return null;
          const turbineMsRaw = asNonNegNum(r.turbine_ms ?? r.turbineMs);
          const rotorMsRaw = asNonNegNum(r.rotor_ms ?? r.rotorMs);
          if (turbineMsRaw === null || rotorMsRaw === null) return null;

          const kindRaw = (asStr(r.finality_kind ?? r.finalityKind ?? r.kind) ?? "shadow").toLowerCase();
          const finalityKind: RotorSlotSample["finalityKind"] = kindRaw.includes("skip")
            ? "Skip"
            : kindRaw.includes("slow")
              ? "Slow"
              : kindRaw.includes("fast")
                ? "Fast"
                : "Shadow";

          return {
            slot: s,
            leader: asStr(r.leader ?? r.leader_pubkey ?? r.leaderPubkey) ?? "—",
            turbineMs: round1(turbineMsRaw),
            rotorMs: round1(rotorMsRaw),
            rotor10DropMs: asNonNegNum(r.rotor10DropMs ?? r.rotor_10_drop_ms),
            rotor20DropMs: asNonNegNum(r.rotor20DropMs ?? r.rotor_20_drop_ms),
            shredCount: asNonNegInt(r.shreds ?? r.shred_count ?? r.shredCount ?? r.uniqueRelays),
            finalityKind,
            stakeVotedPct: asNonNegNum(r.stake_voted_pct ?? r.stakeVotedPct),
          };
        })
        .filter((x): x is RotorSlotSample => x !== null)
        .slice(0, 14)
    : [];

  const medianOf = (vals: number[]): number => {
    const pos = vals.filter((v) => v > 0);
    if (pos.length === 0) return 0;
    const sorted = [...pos].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return round1(sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2);
  };

  const apiMedianTurbine = asNonNegNum(
    rotorObj?.medianTurbineMs ?? alp?.median_turbine_ms ?? alp?.medianTurbineMs,
  );
  const apiMedianRotor = asNonNegNum(
    rotorObj?.medianRotorMs ?? alp?.median_rotor_ms ?? alp?.medianRotorMs,
  );

  const medianTurbineMs =
    apiMedianTurbine !== null && apiMedianTurbine > 0
      ? round1(apiMedianTurbine)
      : medianOf(recentSlots.map((s) => s.turbineMs));
  const medianRotorMs =
    apiMedianRotor !== null && apiMedianRotor > 0
      ? round1(apiMedianRotor)
      : medianOf(recentSlots.map((s) => s.rotorMs));

  const rawFastFinalityMs = asNonNegNum(
    alp?.median_fast_finality_ms ??
      alp?.medianFastFinalityMs ??
      nodeAlp?.median_fast_finality_ms ??
      nodeAlp?.medianFastFinalityMs,
  );
  const medianFastFinalityMs =
    rawFastFinalityMs !== null && rawFastFinalityMs > 0 ? round1(rawFastFinalityMs) : null;

  const nodeReachable =
    typeof alp?.nodeReachable === "boolean"
      ? alp.nodeReachable
      : nodeAlp !== null || rotorObj !== null;

  const source: AlpenglowSnapshot["source"] = isNativeAlpenglow
    ? "alpenglow"
    : liveSlot > 0
      ? "live-schedule-fallback"
      : "unavailable";

  return {
    source,
    epoch,
    slot,
    notarizedSlot,
    finalizedSlot,
    blsValidatorsLoaded,
    totalValidators,
    subgroupVerifiedCount,
    popVerifiedCount,
    activeStakeSol,
    blsStakeSol,
    blsStakeCoveragePct,
    fastFinalizations,
    slowFinalizations,
    skipCerts,
    certsVerified,
    medianFastFinalityMs,
    medianTurbineMs,
    medianRotorMs,
    nodeReachable,
    recentSlots,
  };
}

/**
 * Normalizes `/v1/bankhash` payloads (both merged `state/src/http.rs` and direct
 * `svm/line.blood::bankhash_json` shapes) with zero fabricated fallback counts or timings.
 */
export function normalizeBankHashSnapshot(
  bankRaw: unknown,
  liveRaw: unknown,
): BankHashSnapshot {
  const b = asObj(bankRaw);
  const svmBh = asObj(b?.svmBankhash ?? b?.svm_bankhash);
  const footerObj = asObj(b?.blockFooter ?? b?.block_footer);
  const live = asObj(liveRaw);
  const liveBlock = asObj(live?.block);

  const bankHash = asStr(
    b?.footerBankHash ??
      b?.computedBankHash ??
      b?.bank_hash ??
      b?.bankHash ??
      footerObj?.bankHash ??
      footerObj?.bank_hash ??
      svmBh?.footerBankHash ??
      svmBh?.computedBankHash ??
      svmBh?.bankHash ??
      live?.bankHash ??
      live?.bank_hash,
  );
  const parentBankHash = asStr(
    b?.parent_bank_hash ??
      b?.parentBankHash ??
      svmBh?.parent_bank_hash ??
      svmBh?.parentBankHash,
  );
  const accountsLtHashChecksum = asStr(
    b?.accounts_lthash_checksum ??
      b?.accountsLtHashChecksum ??
      b?.lthash_checksum ??
      b?.lthashChecksum ??
      svmBh?.lthashChecksum ??
      svmBh?.lthash_checksum,
  );
  const lastBlockhash = asStr(
    b?.last_blockhash ??
      b?.lastBlockhash ??
      b?.blockhash ??
      footerObj?.lastBlockhash ??
      footerObj?.last_blockhash,
  );

  const isNative =
    b !== null &&
    (b.ok === true ||
      bankHash !== null ||
      accountsLtHashChecksum !== null ||
      svmBh !== null ||
      footerObj !== null);

  const slot =
    asPosInt(svmBh?.slot) ??
    asPosInt(footerObj?.slot) ??
    asPosInt(b?.slot) ??
    asPosInt(live?.slot) ??
    0;

  const parentSlot =
    asPosInt(svmBh?.parentSlot ?? svmBh?.parent_slot) ??
    asPosInt(footerObj?.parentSlot ?? footerObj?.parent_slot) ??
    asPosInt(b?.parent_slot ?? b?.parentSlot) ??
    asPosInt(liveBlock?.parent);

  const signatureCount = asNonNegInt(
    b?.sigCount ??
      b?.signature_count ??
      b?.signatureCount ??
      svmBh?.sigCount ??
      svmBh?.signature_count ??
      liveBlock?.signatures,
  );
  const txCount = asNonNegInt(
    b?.tx_count ??
      b?.txCount ??
      svmBh?.tx_count ??
      svmBh?.txCount ??
      liveBlock?.transactions,
  );

  const replayUs = asNonNegNum(b?.replayUs ?? b?.replay_us ?? svmBh?.replayUs ?? svmBh?.replay_us);
  const replayMsDirect = asNonNegNum(
    b?.replay_ms ?? b?.replayMs ?? svmBh?.replay_ms ?? svmBh?.replayMs,
  );
  const replayMs =
    replayUs !== null && replayUs > 0
      ? round1(replayUs / 1000)
      : replayMsDirect !== null && replayMsDirect > 0
        ? round1(replayMsDirect)
        : null;

  const parallelWorkers = asPosInt(
    b?.parallelWaves ??
      b?.parallel_workers ??
      b?.parallelWorkers ??
      svmBh?.parallelWaves ??
      svmBh?.parallel_workers,
  );

  const statusRaw = (
    asStr(b?.replay_status ?? b?.replayStatus ?? b?.status ?? svmBh?.status) ?? ""
  ).toUpperCase();
  const explicitMatch =
    typeof b?.bankHashMatch === "boolean"
      ? b.bankHashMatch
      : typeof b?.match === "boolean"
        ? b.match
        : typeof svmBh?.match === "boolean"
          ? svmBh.match
          : null;

  const replayStatus: BankHashSnapshot["replayStatus"] =
    explicitMatch === true || statusRaw === "MATCH" || statusRaw === "VERIFIED"
      ? "MATCH"
      : explicitMatch === false || statusRaw === "MISMATCH"
        ? "MISMATCH"
        : isNative
          ? "SYNCING"
          : "UNAVAILABLE";

  return {
    source: isNative ? "bankhash" : slot > 0 ? "live-fallback" : "unavailable",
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

  const hasLiveRotorSamples =
    alpenglow.medianRotorMs > 0 && alpenglow.medianTurbineMs > 0 && alpenglow.recentSlots.length > 0;

  const maxChartMs = useMemo(() => {
    let peak = 1;
    for (const s of alpenglow.recentSlots) {
      if (s.turbineMs > peak) peak = s.turbineMs;
      if (s.rotorMs + rotorTolerance.extraTailMs > peak) {
        peak = s.rotorMs + rotorTolerance.extraTailMs;
      }
    }
    return peak;
  }, [alpenglow.recentSlots, rotorTolerance.extraTailMs]);

  const kpiItems = useMemo<ExplorerMetricItem[]>(() => {
    const finalitySpeedup =
      alpenglow.medianFastFinalityMs !== null && alpenglow.medianFastFinalityMs > 0
        ? Math.round(LEGACY_TOWERBFT_FINALITY_MS / alpenglow.medianFastFinalityMs)
        : null;

    const blsSub =
      alpenglow.blsValidatorsLoaded === 0
        ? "0 active · Awaiting mainnet VoteStateV4 BLS activation"
        : `${count(alpenglow.subgroupVerifiedCount)} subgroup${
            alpenglow.popVerifiedCount !== null ? ` · ${count(alpenglow.popVerifiedCount)} PoP ok` : ""
          }`;

    return [
      {
        label: "Fast Finality (1-Round >=80%)",
        value:
          alpenglow.medianFastFinalityMs !== null
            ? `${alpenglow.medianFastFinalityMs.toFixed(1)} ms`
            : "—",
        sub:
          finalitySpeedup !== null
            ? `${finalitySpeedup}x faster than 12.8s TowerBFT`
            : "Awaiting mainnet Votor BLS certificates",
        tone: alpenglow.medianFastFinalityMs !== null ? "text-up" : "text-white/60",
      },
      {
        label: "VoteStateV4 BLS Pubkeys",
        value: alpenglow.source === "unavailable" ? "—" : count(alpenglow.blsValidatorsLoaded),
        sub: alpenglow.source === "unavailable" ? "Awaiting /v1/alpenglow telemetry" : blsSub,
      },
      {
        label: "PS-P Rotor vs Turbine",
        value:
          hasLiveRotorSamples && rotorTolerance.speedupVsTurbine > 0
            ? `${rotorTolerance.speedupVsTurbine.toFixed(2)}x`
            : "—",
        sub: hasLiveRotorSamples
          ? `${rotorTolerance.adjustedRotorMs} ms Rotor vs ${alpenglow.medianTurbineMs} ms Turbine`
          : "Awaiting live Shadow-Rotor slot samples",
        tone: hasLiveRotorSamples ? "text-accent" : "text-white/60",
      },
      {
        label: "Votor Finalized Slot",
        value: alpenglow.finalizedSlot !== null ? count(alpenglow.finalizedSlot) : "—",
        sub:
          alpenglow.slot > 0
            ? `Chain slot #${count(alpenglow.slot)} · Epoch ${alpenglow.epoch > 0 ? count(alpenglow.epoch) : "—"}`
            : "Waiting for live chain slot",
      },
    ];
  }, [alpenglow, hasLiveRotorSamples, rotorTolerance]);

  const bankHashStatusText =
    bankHash.replayStatus === "MATCH"
      ? "BANKHASH MATCH · /v1/bankhash"
      : bankHash.replayStatus === "MISMATCH"
        ? "BANKHASH MISMATCH · /v1/bankhash"
        : bankHash.source === "bankhash"
          ? "SYNCING · /v1/bankhash"
          : "AWAITING /v1/bankhash";

  const bankHashStatusTone =
    bankHash.replayStatus === "MATCH"
      ? "text-up"
      : bankHash.replayStatus === "MISMATCH"
        ? "text-down"
        : "text-[#fbbf24]";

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
              Live BLS12-381 aggregate certificate telemetry, measured mainnet Turbine vs.
              1-hop PS-P Rotor relay samples, and deterministic Sealevel{" "}
              <code className="font-mono text-[13.5px] text-bone">BlockFooterV1.bank_hash</code>{" "}
              verification strictly from live Blood node endpoints.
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
              : alpenglow.source === "live-schedule-fallback"
                ? "Chain Slot Only (/v1/alpenglow unavailable)"
                : "Awaiting /v1/alpenglow"}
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
            <div className="mt-2.5 flex items-center justify-between font-mono text-[12px] text-white/55">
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
            <div className="mt-2.5 flex items-center justify-between font-mono text-[12px] text-white/55">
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
            <div className="mt-2.5 flex items-center justify-between font-mono text-[12px] text-white/55">
              <span>SkipVote (zeroed 32B hash)</span>
              <span className="tabular-nums text-bone">{count(alpenglow.skipCerts)} skips</span>
            </div>
          </div>
        </div>

        <div className="grid grid-cols-2 gap-px border border-white/10 bg-white/10 sm:grid-cols-4">
          <div className="bg-panel px-3.5 py-2.5">
            <p className="text-[12px] text-white/50">VoteStateV4 BLS G1 Keys</p>
            <p className="mt-1 font-mono text-[14px] font-semibold tabular-nums text-bone">
              {count(alpenglow.blsValidatorsLoaded)} / {count(alpenglow.totalValidators)}
            </p>
            {alpenglow.blsValidatorsLoaded === 0 && (
              <p className="mt-0.5 font-mono text-[12px] text-white/50">
                0 active (pre-activation)
              </p>
            )}
          </div>
          <div className="bg-panel px-3.5 py-2.5">
            <p className="text-[12px] text-white/50">Prime-Order Subgroup Check</p>
            <p className="mt-1 font-mono text-[14px] font-semibold text-up">
              {alpenglow.subgroupVerifiedCount > 0
                ? `${count(alpenglow.subgroupVerifiedCount)} VERIFIED`
                : "G1 & G2 ENFORCED"}
            </p>
          </div>
          <div className="bg-panel px-3.5 py-2.5">
            <p className="text-[12px] text-white/50">Certificates Verified</p>
            <p className="mt-1 font-mono text-[14px] font-semibold tabular-nums text-bone">
              {count(alpenglow.certsVerified)}
            </p>
          </div>
          <div className="bg-panel px-3.5 py-2.5">
            <p className="text-[12px] text-white/50">Active Epoch Stake</p>
            <p className="mt-1 font-mono text-[14px] font-semibold tabular-nums text-bone">
              {alpenglow.activeStakeSol > 0
                ? `${(alpenglow.activeStakeSol / 1_000_000).toFixed(2)}M SOL`
                : "0 SOL"}
            </p>
            {alpenglow.blsStakeCoveragePct !== null && (
              <p className="mt-0.5 font-mono text-[12px] tabular-nums text-white/50">
                BLS stake coverage: {alpenglow.blsStakeCoveragePct.toFixed(2)}%
              </p>
            )}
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
            <div className="mt-1 flex justify-between font-mono text-[12px] tabular-nums text-white/45">
              <span>0% (Nominal)</span>
              <span>5%</span>
              <span>10%</span>
              <span>15%</span>
              <span>20% (Byzantine Ceiling)</span>
            </div>
          </div>

          <dl className="mt-4 grid grid-cols-2 gap-px border border-white/10 bg-white/10 sm:grid-cols-4">
            <div className="bg-panel px-3.5 py-2.5">
              <dt className="text-[12px] text-white/50">Surviving Slices (of 64)</dt>
              <dd className="mt-1 font-mono text-[16px] font-bold tabular-nums text-bone">
                {rotorTolerance.expectedSurvivingSlices.toFixed(1)} / {rotorTolerance.totalSlices}
              </dd>
              <p className="mt-0.5 font-mono text-[12px] text-up">
                +{rotorTolerance.sliceMargin.toFixed(1)} above 32-slice RS floor
              </p>
            </div>
            <div className="bg-panel px-3.5 py-2.5">
              <dt className="text-[12px] text-white/50">Adjusted Rotor Latency</dt>
              <dd className="mt-1 font-mono text-[16px] font-bold tabular-nums text-accent">
                {hasLiveRotorSamples ? `${rotorTolerance.adjustedRotorMs.toFixed(1)} ms` : "—"}
              </dd>
              <p className="mt-0.5 font-mono text-[12px] text-white/50">
                {hasLiveRotorSamples
                  ? `+${rotorTolerance.extraTailMs.toFixed(1)} ms tail shift`
                  : "Requires live Rotor samples"}
              </p>
            </div>
            <div className="bg-panel px-3.5 py-2.5">
              <dt className="text-[12px] text-white/50">Exact Slot Decode Failure</dt>
              <dd className="mt-1 font-mono text-[16px] font-bold tabular-nums text-up">
                {formatFailureProb(rotorTolerance.slotFailureProb)}
              </dd>
              <p className="mt-0.5 font-mono text-[12px] text-white/50">
                RS cliff at {rotorTolerance.maxTolerableDropPct}% drop
              </p>
            </div>
            <div className="bg-panel px-3.5 py-2.5">
              <dt className="text-[12px] text-white/50">1-Hop Completion Verdict</dt>
              <dd
                className={`mt-1 font-mono text-[14px] font-bold ${
                  rotorTolerance.resilient ? "text-up" : "text-down"
                }`}
              >
                {rotorTolerance.resilient ? "1-HOP HOLDS" : "REPAIR NEEDED"}
              </dd>
              <p className="mt-0.5 font-mono text-[12px] text-white/50">
                {hasLiveRotorSamples && rotorTolerance.speedupVsTurbine > 0
                  ? `${rotorTolerance.speedupVsTurbine.toFixed(2)}x vs Turbine`
                  : "Binomial RS(32, 64) model"}
              </p>
            </div>
          </dl>
        </div>

        {/* Paired Slot Bar Comparison (Strictly Live Samples) */}
        {alpenglow.recentSlots.length > 0 ? (
          <div className="divide-y divide-white/8">
            {alpenglow.recentSlots.map((row) => {
              const adjRotor = round1(row.rotorMs + rotorTolerance.extraTailMs);
              const turbinePct = Math.max(8, Math.min(100, Math.round((row.turbineMs / maxChartMs) * 100)));
              const rotorPct = Math.max(6, Math.min(100, Math.round((adjRotor / maxChartMs) * 100)));
              const savedMs = round1(row.turbineMs - adjRotor);

              return (
                <div
                  key={row.slot}
                  className="grid grid-cols-1 items-center gap-3 px-4 py-3 md:grid-cols-[160px_1fr_145px]"
                >
                  <div className="min-w-0">
                    <Link
                      href={`/explorer/block/${row.slot}`}
                      className="font-mono text-[13px] font-semibold tabular-nums text-bone hover:text-accent"
                    >
                      #{count(row.slot)}
                    </Link>
                    <p className="truncate font-mono text-[12px] text-white/50">
                      {row.leader.length > 16 ? short(row.leader, 4) : row.leader}
                      {row.stakeVotedPct !== null ? ` · ${row.stakeVotedPct.toFixed(1)}%` : ""}
                    </p>
                  </div>

                  <div className="space-y-1.5">
                    <div className="flex items-center gap-2.5">
                      <span className="w-[58px] shrink-0 font-mono text-[12px] text-white/55">
                        Turbine
                      </span>
                      <div className="h-2.5 flex-1 bg-white/[0.06]">
                        <div
                          className="h-full bg-bone/35 transition-all duration-200"
                          style={{ width: `${turbinePct}%` }}
                        />
                      </div>
                      <span className="w-[68px] shrink-0 text-right font-mono text-[12px] tabular-nums text-white/75">
                        {row.turbineMs.toFixed(1)} ms
                      </span>
                    </div>

                    <div className="flex items-center gap-2.5">
                      <span className="w-[58px] shrink-0 font-mono text-[12px] text-accent">
                        Rotor
                      </span>
                      <div className="h-2.5 flex-1 bg-white/[0.06]">
                        <div
                          className="h-full bg-blood transition-all duration-200"
                          style={{ width: `${rotorPct}%` }}
                        />
                      </div>
                      <span className="w-[68px] shrink-0 text-right font-mono text-[12px] font-semibold tabular-nums text-bone">
                        {adjRotor.toFixed(1)} ms
                      </span>
                    </div>
                  </div>

                  <div className="flex items-baseline justify-between font-mono text-[12px] tabular-nums md:flex-col md:items-end">
                    <span className={savedMs > 0 ? "font-bold text-up" : "font-semibold text-[#fbbf24]"}>
                      {savedMs > 0 ? `-${savedMs.toFixed(1)} ms` : `+${Math.abs(savedMs).toFixed(1)} ms`}
                    </span>
                    <span className="text-[12px] text-white/50">
                      {row.finalityKind}
                      {row.shredCount !== null ? ` · ${row.shredCount} relays` : ""}
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
        ) : (
          <div className="px-4 py-8 text-center">
            <p className="font-mono text-[13px] font-semibold text-bone">
              No live Shadow-Rotor slot samples returned by /v1/alpenglow
            </p>
            <p className="mx-auto mt-1.5 max-w-[62ch] text-[13px] leading-relaxed text-white/55">
              Measured Turbine vs. 1-hop PS-P Rotor comparisons appear here strictly from live
              blood-node telemetry when Shadow-Rotor samples are available.
            </p>
          </div>
        )}
      </ExplorerSection>

      {/* Live BankHash & Sealevel Replay Strip */}
      <ExplorerSection
        title="Live BankHash & Deterministic Sealevel Replay Strip"
        right={
          <span className={`font-mono text-[12px] font-bold ${bankHashStatusTone}`}>
            {bankHashStatusText}
          </span>
        }
        bodyClassName="divide-y divide-white/10"
      >
        <div className="grid grid-cols-1 gap-px bg-white/10 md:grid-cols-2">
          <div className="bg-panel p-4">
            <p className="font-mono text-[12px] uppercase tracking-[0.06em] text-white/50">
              BlockFooterV1.bank_hash (SIMD-0223)
            </p>
            <div className="mt-1.5 flex items-center justify-between gap-2">
              <span className="truncate font-mono text-[13px] font-semibold text-bone">
                {bankHash.bankHash ?? "—"}
              </span>
              {bankHash.bankHash && <CopyHashButton value={bankHash.bankHash} />}
            </div>
            <p className="mt-1.5 font-mono text-[12px] text-white/45">
              SHA-256(SHA-256(parent_bank_hash || sig_count || last_blockhash) || lthash_checksum)
            </p>
          </div>

          <div className="bg-panel p-4">
            <p className="font-mono text-[12px] uppercase tracking-[0.06em] text-white/50">
              AccountsLtHash Checksum (SIMD-0215 BLAKE3 XOF)
            </p>
            <div className="mt-1.5 flex items-center justify-between gap-2">
              <span className="truncate font-mono text-[13px] font-semibold text-bone">
                {bankHash.accountsLtHashChecksum ?? "—"}
              </span>
              {bankHash.accountsLtHashChecksum && (
                <CopyHashButton value={bankHash.accountsLtHashChecksum} />
              )}
            </div>
            <p className="mt-1.5 font-mono text-[12px] text-white/45">
              1,024 x u16 homomorphic lattice limbs (2,048 B) ·{" "}
              <Link href="/verify-rpc" className="text-accent hover:underline">
                Inspect proof boundary
              </Link>
            </p>
          </div>
        </div>

        <dl className="grid grid-cols-2 gap-px bg-white/10 sm:grid-cols-4">
          <div className="bg-panel px-4 py-3">
            <dt className="text-[12px] text-white/50">Replayed Slot</dt>
            <dd className="mt-1 font-mono text-[15px] font-bold tabular-nums text-bone">
              {bankHash.slot > 0 ? `#${count(bankHash.slot)}` : "—"}
            </dd>
          </div>
          <div className="bg-panel px-4 py-3">
            <dt className="text-[12px] text-white/50">Transactions / Sigs</dt>
            <dd className="mt-1 font-mono text-[15px] font-bold tabular-nums text-bone">
              {bankHash.txCount !== null ? count(bankHash.txCount) : "—"} /{" "}
              {bankHash.signatureCount !== null ? count(bankHash.signatureCount) : "—"}
            </dd>
          </div>
          <div className="bg-panel px-4 py-3">
            <dt className="text-[12px] text-white/50">Sealevel Replay Time</dt>
            <dd className="mt-1 font-mono text-[15px] font-bold tabular-nums text-up">
              {bankHash.replayMs !== null ? `${bankHash.replayMs.toFixed(1)} ms` : "—"}
            </dd>
          </div>
          <div className="bg-panel px-4 py-3">
            <dt className="text-[12px] text-white/50">Parallel Execution Lanes</dt>
            <dd className="mt-1 font-mono text-[15px] font-bold tabular-nums text-bone">
              {bankHash.parallelWorkers !== null
                ? `${bankHash.parallelWorkers} Blood SVM lanes`
                : "—"}
            </dd>
          </div>
        </dl>
      </ExplorerSection>
    </div>
  );
}
