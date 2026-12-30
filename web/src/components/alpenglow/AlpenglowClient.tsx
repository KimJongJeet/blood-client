"use client";

import NumberFlow from "@number-flow/react";
import { useCallback, useEffect, useState } from "react";
import { Figures } from "@/components/Figures";
import { Leader } from "@/components/Leader";
import { Panorama } from "@/components/Panorama";
import { BlockLink, Facts, Proof } from "@/components/Proof";
import { Beacons } from "@/lib/beacons";
import { atNode } from "@/lib/door";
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
  peers: number | null;
  validatorSetRoot: string | null;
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
    peers: asPosInt(asObj(live?.live)?.nodes ?? live?.nodes),
    validatorSetRoot: asStr(alp?.epochValidatorSetRoot ?? alp?.epoch_validator_set_root),
    recentSlots,
  };
}

/** What was measured last stays until something newer has been measured: a service that starts anew empties no panel. */
export function keepMeasured(had: AlpenglowSnapshot, next: AlpenglowSnapshot): AlpenglowSnapshot {
  if (next.source !== "alpenglow") return had.source === "alpenglow" ? had : next;
  if (next.recentSlots.length > 0 || had.recentSlots.length === 0) return next;
  const { recentSlots, medianTurbineMs, medianRotorMs } = had;
  return { ...next, recentSlots, medianTurbineMs, medianRotorMs };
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
      svmBh?.executedTxs ??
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
    b !== null && (typeof b.bankHashMatch === "boolean" || b.bankHashMatch === null)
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

const POLL_MS = 2_500;
const ROWS = 6;

export function AlpenglowClient() {
  const [seen, setSeen] = useState<AlpenglowSnapshot>(() => normalizeAlpenglowSnapshot(null, null, null));
  const [beacons] = useState(() => new Beacons(ROTOR_TOTAL_SHREDS, ROTOR_REQUIRED_SHREDS));
  const [burning, setBurning] = useState(ROTOR_TOTAL_SHREDS);

  const poll = useCallback(async () => {
    const answer = await fetch(atNode(ALPENGLOW_API_URL), { cache: "no-store", signal: AbortSignal.timeout(3_000) }).then((r) => (r.ok ? r.json() : null), () => null);
    setSeen((had) => keepMeasured(had, normalizeAlpenglowSnapshot(answer, null, null)));
  }, []);
  useEffect(() => {
    void poll();
    const id = setInterval(() => void (document.hidden || poll()), POLL_MS);
    return () => clearInterval(id);
  }, [poll]);

  const burn = (many: number) => {
    beacons.burn(many);
    setBurning(beacons.burning);
  };
  /** A fire that somebody touches goes out, or burns again. */
  const touch = (event: React.MouseEvent<HTMLElement>) => {
    const canvas = event.currentTarget.querySelector("canvas");
    if (!canvas || (event.target as HTMLElement).closest("label")) return;
    const { left, top, width } = canvas.getBoundingClientRect();
    const fire = beacons.near(((event.clientX - left) * canvas.width) / width, ((event.clientY - top) * canvas.width) / width);
    if (!fire) return;
    beacons.turn(fire);
    setBurning(beacons.burning);
  };

  return (
    <>
      <div onClick={touch}>
        <Panorama title="Alpenglow" lead="Half the fires are enough to bring a block home." show={beacons}>
          <label className="block">
            <span className="flex items-baseline justify-between gap-4 text-[18px] font-semibold">
              Put out fires
              <span className="figures text-[26px]">{burning} burn</span>
            </span>
            <input type="range" min={0} max={ROTOR_TOTAL_SHREDS} value={ROTOR_TOTAL_SHREDS - burning} onChange={(event) => burn(ROTOR_TOTAL_SHREDS - Number(event.target.value))} className="slide mt-2" />
          </label>
          <p aria-live="polite" className="mt-3 text-[18px] text-white/90">{burning >= ROTOR_REQUIRED_SHREDS ? "The block comes home." : "Too few. The village stays dark."}</p>
        </Panorama>
      </div>

      <Figures
        items={[
          [seen.medianTurbineMs ? <NumberFlow key="today" value={seen.medianTurbineMs} suffix=" ms" /> : "…", "to reach us today"],
          [seen.medianRotorMs ? <NumberFlow key="fires" value={seen.medianRotorMs} suffix=" ms" /> : "…", "over the fires"],
          [seen.blsValidatorsLoaded ? <NumberFlow key="ready" value={seen.blsValidatorsLoaded} /> : "…", "validators ready"],
        ]}
      />

      <div className="mt-5 grid grid-cols-[minmax(0,1fr)] gap-5 lg:grid-cols-[minmax(0,1.42fr)_minmax(0,1fr)]">
        <Proof
          title="Block by block"
          heads={[["Block"], ["Leader"], ["Today", "text-right"], ["Over the fires", "text-right max-sm:hidden"]]}
          columns="grid-cols-[6.6rem_minmax(0,1fr)_3.2rem] sm:grid-cols-[6.6rem_minmax(0,1fr)_5rem_8rem]"
          rows={ROWS}
          lines={seen.recentSlots.slice(0, ROWS + 1).map(({ slot, leader, turbineMs, rotorMs }) => ({ key: `${slot}`, cells: [<BlockLink key="block" slot={slot} />, <Leader key="leader" name={leader} />, `${turbineMs} ms`, `${rotorMs} ms`] }))}
        />
        <Facts
          title="Who is ready"
          items={[
            ["Epoch", seen.epoch ? count(seen.epoch) : null],
            ["Validators", seen.totalValidators ? `${count(seen.blsValidatorsLoaded)} of ${count(seen.totalValidators)}` : null],
            ["Their stake", seen.activeStakeSol ? `${count(Math.round(seen.activeStakeSol))} SOL` : null],
            ["Pieces of a block", count(ROTOR_TOTAL_SHREDS)],
            ["Enough to rebuild it", count(ROTOR_REQUIRED_SHREDS)],
            ["Root of the set", seen.validatorSetRoot ? <span title={seen.validatorSetRoot}>{short(seen.validatorSetRoot, 6)}</span> : null],
          ]}
        />
      </div>
    </>
  );
}
