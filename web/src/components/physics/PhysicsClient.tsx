"use client";

import {
  ArrowClockwise,
  ArrowRight,
  ArrowUpRight,
  Pause,
  Play,
} from "@phosphor-icons/react";
import Link from "next/link";
import type React from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  type ExplorerMetricItem,
  ExplorerMetricStrip,
  ExplorerSection,
} from "@/components/explorer/ExplorerParts";
import { clientName } from "@/lib/clients";
import { count, short } from "@/lib/format";

// === PURE PHYSICS HELPERS ===

export type ShredOrigin = "missing" | "turbine" | "repair" | "fec";

export interface FecSetRow {
  setIndex: number;
  shreds: ShredOrigin[];
  codingCount: number;
  recoveredCount: number;
  repairCount: number;
  turbineCount: number;
  rsDecodeUs: number | null;
  verifyTileId: number | null;
  verifyUs: number | null;
  firstShredUs: number | null;
  closeUs: number | null;
  txCount: number;
  sealed: boolean;
}

export interface VerifyTileLane {
  tileId: number;
  name: string;
  active: boolean;
  midSlotHitPct: number | null;
  verifiedSigs: number | null;
  verifiedSets: number;
  verifyUs: number | null;
  inFlight: number | null;
  utilizationPct: number | null;
}

export interface PipelineStageMetric {
  id: "turbine" | "fec" | "verify" | "bshm" | "svm" | "stream";
  label: string;
  sublabel: string;
  latencyUs: number | null;
  throughput: string;
  accent: "bone" | "amber" | "crimson" | "up";
}

export interface PhysicsSlotSnapshot {
  slot: number;
  parent: number | null;
  leader: string | null;
  leaderClient: string | null;
  phase: string;
  shredsReceived: number;
  shredsTotal: number;
  fecRecoveredInSlot: number;
  repairInSlot: number;
  turbineInSlot: number;
  transactions: number;
  signatures: number | null;
  checked: number | null;
  lateMs: number | null;
  verifyMidSlotHits: number;
  setsClosed: number;
  verifyEndUs: number | null;
  confirmUs: number | null;
  bshmPubUs: number | null;
  endsBlockUs: number | null;
  sets: FecSetRow[];
}

export interface PhysicsSnapshot {
  source: "physics";
  endpointUsed: string;
  at: number;
  slot: number;
  bankHash: string | null;
  nodes: number | null;
  passed: number | null;
  missed: number | null;
  rttMs: number | null;
  tvuShreds: number;
  codingShreds: number;
  fecRecovered: number;
  verifyWorkers: number | null;
  verifyParallel: number | null;
  verifyMidSlotHits: number;
  verifyMidSlotPct: number | null;
  shmPublished: number | null;
  asked: number | null;
  answered: number;
  helpers: number | null;
  ringCapacity: number | null;
  trackedSlots: number | null;
  activeSlot: PhysicsSlotSnapshot;
  recentSlots: PhysicsSlotSnapshot[];
  tiles: VerifyTileLane[];
  pipeline: PipelineStageMetric[];
  totalPipelineUs: number | null;
}

type RawRecord = Record<string, unknown>;

const SHREDS_PER_FEC_SET = 32;

function asObj(v: unknown): RawRecord {
  return typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as RawRecord)
    : {};
}

function asFiniteNum(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "") {
    const parsed = Number(v);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function asNonNegNum(v: unknown): number | null {
  const n = asFiniteNum(v);
  return n !== null && n >= 0 ? n : null;
}

function asNonNegInt(v: unknown): number | null {
  const n = asNonNegNum(v);
  return n !== null ? Math.floor(n) : null;
}

function asPosInt(v: unknown): number | null {
  const n = asFiniteNum(v);
  if (n === null || n <= 0) return null;
  return Math.floor(n);
}

function asStr(v: unknown): string | null {
  return typeof v === "string" && v.trim().length > 0 ? v.trim() : null;
}

function decodeShredOrigin(code: unknown): ShredOrigin {
  if (typeof code === "number") {
    if (code === 3) return "fec";
    if (code === 2) return "repair";
    if (code === 1) return "turbine";
    return "missing";
  }
  if (typeof code === "string") {
    const low = code.trim().toLowerCase();
    if (
      low === "fec" ||
      low === "rs" ||
      low === "rs-fec" ||
      low === "reconstructed" ||
      low === "recovered"
    ) {
      return "fec";
    }
    if (low === "repair" || low === "repaired" || low === "fetched") {
      return "repair";
    }
    if (low === "turbine" || low === "tvu" || low === "direct" || low === "data") {
      return "turbine";
    }
  }
  return "missing";
}

function parseLeaderField(
  raw: unknown,
  fallbackClient?: unknown,
): { leader: string | null; leaderClient: string | null } {
  if (Array.isArray(raw)) {
    const name = asStr(raw[1]);
    const clientCode = asFiniteNum(raw[2]);
    return {
      leader: name,
      leaderClient: clientCode !== null && clientCode >= 0 ? clientName(clientCode) : null,
    };
  }
  const leader = asStr(raw);
  const clientText = asStr(fallbackClient);
  if (clientText) return { leader, leaderClient: clientText };
  const clientCode = asFiniteNum(fallbackClient);
  return {
    leader,
    leaderClient: clientCode !== null && clientCode >= 0 ? clientName(clientCode) : null,
  };
}

function buildSetsFromExplicit(rawSets: unknown[]): FecSetRow[] {
  const out: FecSetRow[] = [];
  for (let i = 0; i < rawSets.length; i++) {
    const item = asObj(rawSets[i]);
    const setIndex =
      asNonNegInt(item.set_idx ?? item.setIndex ?? item.set_index ?? item.index ?? item.id) ?? i;
    const shreds: ShredOrigin[] = new Array<ShredOrigin>(SHREDS_PER_FEC_SET).fill("missing");

    const explicitArray = item.shreds ?? item.cells ?? item.states;
    if (Array.isArray(explicitArray)) {
      for (let j = 0; j < Math.min(SHREDS_PER_FEC_SET, explicitArray.length); j++) {
        shreds[j] = decodeShredOrigin(explicitArray[j]);
      }
    } else {
      const dataMask =
        (asNonNegInt(
          item.dataMask ?? item.data_mask ?? item.have ?? item.turbineMask ?? item.turbine_mask,
        ) ?? 0) >>> 0;
      const repairMask = (asNonNegInt(item.repairMask ?? item.repair_mask) ?? 0) >>> 0;
      const fecMask =
        (asNonNegInt(item.fecMask ?? item.fec_mask ?? item.recoveredMask ?? item.recovered_mask) ??
          0) >>> 0;
      for (let j = 0; j < SHREDS_PER_FEC_SET; j++) {
        const bit = (1 << j) >>> 0;
        if ((fecMask & bit) !== 0) shreds[j] = "fec";
        else if ((repairMask & bit) !== 0) shreds[j] = "repair";
        else if ((dataMask & bit) !== 0) shreds[j] = "turbine";
      }
    }

    let turbineCount = 0;
    let repairCount = 0;
    let recoveredCount = 0;
    for (let j = 0; j < SHREDS_PER_FEC_SET; j++) {
      if (shreds[j] === "turbine") turbineCount++;
      else if (shreds[j] === "repair") repairCount++;
      else if (shreds[j] === "fec") recoveredCount++;
    }

    const explicitTurbine = asNonNegInt(item.turbine_count ?? item.turbineCount);
    const explicitRepair = asNonNegInt(item.repair_count ?? item.repairCount);
    const explicitFec = asNonNegInt(item.fec_recovered_count ?? item.fecRecoveredCount);
    if (turbineCount === 0 && explicitTurbine !== null) turbineCount = explicitTurbine;
    if (repairCount === 0 && explicitRepair !== null) repairCount = explicitRepair;
    if (recoveredCount === 0 && explicitFec !== null) recoveredCount = explicitFec;

    const codingCount = Math.min(
      SHREDS_PER_FEC_SET,
      asNonNegInt(item.codingCount ?? item.coding_count ?? item.coding) ?? 0,
    );
    const rsDecodeUs = asNonNegInt(item.rs_decode_us ?? item.rsDecodeUs);
    const verifyTileId = asNonNegInt(item.verify_tile_id ?? item.verifyTileId);
    const verifyUs = asNonNegInt(item.verify_us ?? item.verifyUs);
    const firstShredUs = asNonNegInt(item.first_shred_us ?? item.firstShredUs);
    const closeUs = asNonNegInt(item.close_us ?? item.closeUs);
    const txCount = asNonNegInt(item.tx_count ?? item.txCount) ?? 0;

    const sealed =
      item.sealed === true ||
      turbineCount + repairCount + recoveredCount === SHREDS_PER_FEC_SET;

    out.push({
      setIndex,
      shreds,
      codingCount,
      recoveredCount,
      repairCount,
      turbineCount,
      rsDecodeUs,
      verifyTileId,
      verifyUs,
      firstShredUs,
      closeUs,
      txCount,
      sealed,
    });
  }
  return out;
}

function parseSlotRecord(raw: unknown): PhysicsSlotSnapshot | null {
  const s = asObj(raw);
  const slotNum = asPosInt(s.slot);
  if (slotNum === null) return null;

  const leaderInfo = parseLeaderField(s.leader, s.leaderClient ?? s.leader_client);
  const rawSets = Array.isArray(s.sets)
    ? s.sets
    : Array.isArray(s.fecSets)
      ? s.fecSets
      : Array.isArray(s.fec_sets)
        ? s.fec_sets
        : [];
  const sets = buildSetsFromExplicit(rawSets);

  let shredsReceivedFromSets = 0;
  let fecFromSets = 0;
  let repairFromSets = 0;
  let turbineFromSets = 0;
  let sealedFromSets = 0;
  for (const row of sets) {
    shredsReceivedFromSets += row.turbineCount + row.repairCount + row.recoveredCount;
    fecFromSets += row.recoveredCount;
    repairFromSets += row.repairCount;
    turbineFromSets += row.turbineCount;
    if (row.sealed) sealedFromSets++;
  }

  const turbineInSlot = asNonNegInt(s.turbine_shreds ?? s.turbineShreds) ?? turbineFromSets;
  const repairInSlot = asNonNegInt(s.repair_shreds ?? s.repairShreds) ?? repairFromSets;
  const fecRecoveredInSlot = asNonNegInt(s.fec_recovered ?? s.fecRecovered) ?? fecFromSets;
  const shredsReceived =
    sets.length > 0 ? shredsReceivedFromSets : turbineInSlot + repairInSlot + fecRecoveredInSlot;

  return {
    slot: slotNum,
    parent: asPosInt(s.parent ?? s.parentSlot ?? s.parent_slot),
    leader: leaderInfo.leader,
    leaderClient: leaderInfo.leaderClient,
    phase: asStr(s.phase) ?? "Unknown",
    shredsReceived,
    shredsTotal: sets.length * SHREDS_PER_FEC_SET,
    fecRecoveredInSlot,
    repairInSlot,
    turbineInSlot,
    transactions: asNonNegInt(s.transactions ?? s.tx_count ?? s.txCount) ?? 0,
    signatures: asNonNegInt(s.signatures),
    checked: asNonNegInt(s.checked),
    lateMs: asNonNegNum(s.late ?? s.lateMs ?? s.late_ms),
    verifyMidSlotHits: asNonNegInt(s.verify_mid_slot_hits ?? s.verifyMidSlotHits) ?? 0,
    setsClosed: asNonNegInt(s.sets_closed ?? s.setsClosed) ?? sealedFromSets,
    verifyEndUs: asNonNegInt(s.verify_end_us ?? s.verifyEndUs),
    confirmUs: asNonNegInt(s.confirm_us ?? s.confirmUs),
    bshmPubUs: asNonNegInt(s.bshm_pub_us ?? s.bshmPubUs),
    endsBlockUs: asNonNegInt(s.ends_block_us ?? s.endsBlockUs),
    sets,
  };
}

function parseExplicitTiles(rawTiles: unknown[]): VerifyTileLane[] {
  return rawTiles
    .slice(0, 8)
    .map((entry, idx) => {
      const t = asObj(entry);
      const tileId = asNonNegInt(t.tileId ?? t.tile_id ?? t.id ?? t.core) ?? idx;
      const verifiedSigs = asNonNegInt(
        t.verifiedSigs ?? t.verified_sigs ?? t.verifyParallel ?? t.verify_parallel ?? t.sigs,
      );
      const rawMidPct = asNonNegNum(
        t.midSlotHitPct ?? t.mid_slot_hit_pct ?? t.verifyMidSlotPct ?? t.midSlotPct,
      );
      const verifyUs = asNonNegInt(
        t.verifyUs ?? t.verify_us ?? t.latencyUs ?? t.latency_us ?? t.avgUs ?? t.avg_us,
      );
      const inFlight = asNonNegInt(t.inFlight ?? t.in_flight ?? t.queue);
      const active = t.active !== false;
      const rawUtil = asNonNegNum(
        t.utilizationPct ?? t.utilization_pct ?? t.loadPct ?? t.load_pct,
      );
      return {
        tileId,
        name: asStr(t.name) ?? `Tile ${tileId}`,
        active,
        midSlotHitPct:
          rawMidPct !== null ? Math.round(Math.min(100, rawMidPct) * 10) / 10 : null,
        verifiedSigs,
        verifiedSets: asNonNegInt(t.verifiedSets ?? t.verified_sets) ?? 0,
        verifyUs,
        inFlight,
        utilizationPct: rawUtil !== null ? Math.round(Math.min(100, rawUtil)) : null,
      };
    });
}

function aggregateTilesFromSlots(slots: readonly PhysicsSlotSnapshot[]): VerifyTileLane[] {
  const map = new Map<
    number,
    { sets: number; txCount: number; verifyUsSum: number; verifyUsCount: number }
  >();
  for (const s of slots) {
    for (const row of s.sets) {
      if (row.verifyTileId === null) continue;
      const cur = map.get(row.verifyTileId) ?? {
        sets: 0,
        txCount: 0,
        verifyUsSum: 0,
        verifyUsCount: 0,
      };
      cur.sets += 1;
      cur.txCount += row.txCount;
      if (row.verifyUs !== null && row.verifyUs > 0) {
        cur.verifyUsSum += row.verifyUs;
        cur.verifyUsCount += 1;
      }
      map.set(row.verifyTileId, cur);
    }
  }
  return [...map.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([tileId, stat]) => ({
      tileId,
      name: `Tile ${tileId}`,
      active: stat.sets > 0,
      midSlotHitPct: null,
      verifiedSigs: stat.txCount > 0 ? stat.txCount : null,
      verifiedSets: stat.sets,
      verifyUs:
        stat.verifyUsCount > 0 ? Math.round(stat.verifyUsSum / stat.verifyUsCount) : null,
      inFlight: null,
      utilizationPct: null,
    }));
}

function avgPositive(values: readonly (number | null)[]): number | null {
  let sum = 0;
  let n = 0;
  for (const v of values) {
    if (v !== null && Number.isFinite(v) && v > 0) {
      sum += v;
      n += 1;
    }
  }
  return n > 0 ? Math.round(sum / n) : null;
}

function parsePipelineStages(
  rawPipeline: unknown,
  activeSlot: PhysicsSlotSnapshot,
  metrics: {
    tvuShreds: number;
    answered: number;
    codingShreds: number;
    fecRecovered: number;
    verifyParallel: number | null;
    verifyWorkers: number | null;
    shmPublished: number | null;
    passed: number | null;
    tilesAvgUs: number | null;
  },
): PipelineStageMetric[] {
  const p = asObj(rawPipeline);

  const turbineUs =
    asNonNegInt(p.turbineUs ?? p.turbine_us ?? p.ingestUs ?? p.ingest_us) ??
    avgPositive(activeSlot.sets.map((s) => s.firstShredUs));

  const fecUs =
    asNonNegInt(p.fecUs ?? p.fec_us ?? p.rsFecUs ?? p.rs_fec_us) ??
    avgPositive(activeSlot.sets.map((s) => s.rsDecodeUs));

  const verifyUs =
    asNonNegInt(p.verifyUs ?? p.verify_us ?? p.sigverifyUs ?? p.sigverify_us) ??
    avgPositive(activeSlot.sets.map((s) => s.verifyUs)) ??
    metrics.tilesAvgUs;

  const bshmUs =
    asNonNegInt(p.bshmUs ?? p.bshm_us ?? p.shmUs ?? p.shm_us) ?? activeSlot.bshmPubUs;

  const svmUs =
    asNonNegInt(p.svmUs ?? p.svm_us ?? p.execUs ?? p.exec_us) ?? activeSlot.confirmUs;

  const streamUs = asNonNegInt(
    p.streamUs ?? p.stream_us ?? p.grpcUs ?? p.grpc_us ?? p.wsUs ?? p.ws_us,
  );

  return [
    {
      id: "turbine",
      label: "Turbine / Repair",
      sublabel: "UDP TVU + Repair",
      latencyUs: turbineUs,
      throughput: `${count(metrics.tvuShreds)} tvu · ${count(metrics.answered)} rep`,
      accent: "bone",
    },
    {
      id: "fec",
      label: "RS-FEC",
      sublabel: "Blood GF(2^8)",
      latencyUs: fecUs,
      throughput: `${count(metrics.fecRecovered)} rec · ${count(metrics.codingShreds)} parity`,
      accent: "crimson",
    },
    {
      id: "verify",
      label: "Verify Tiles",
      sublabel:
        metrics.verifyWorkers !== null ? `${metrics.verifyWorkers}x Ed25519` : "Ed25519 Verify",
      latencyUs: verifyUs,
      throughput:
        metrics.verifyParallel !== null
          ? `${count(metrics.verifyParallel)} sigs`
          : `${count(activeSlot.verifyMidSlotHits)} mid-slot hits`,
      accent: "amber",
    },
    {
      id: "bshm",
      label: "/dev/shm BSHM v3",
      sublabel: "Zero-Copy Ring",
      latencyUs: bshmUs,
      throughput:
        metrics.shmPublished !== null
          ? `${count(metrics.shmPublished)} pub`
          : activeSlot.bshmPubUs !== null
            ? `${count(activeSlot.setsClosed)} sets closed`
            : "Awaiting ring timing",
      accent: "up",
    },
    {
      id: "svm",
      label: "SVM",
      sublabel: "sBPF Runtime",
      latencyUs: svmUs,
      throughput:
        metrics.passed !== null
          ? `${count(metrics.passed)} blocks`
          : `${count(activeSlot.transactions)} txs in slot`,
      accent: "bone",
    },
    {
      id: "stream",
      label: "gRPC / WS",
      sublabel: "Edge Broadcast",
      latencyUs: streamUs,
      throughput: streamUs !== null ? "Live stream" : "Awaiting fanout metric",
      accent: "up",
    },
  ];
}

/**
 * Normalizes live `/v1/physics` payloads (both `node/physics.blood` SlotPhysics rings and
 * structured `/v1/physics` objects). Returns `null` if no live slot telemetry is present;
 * never synthesizes fake slots, jitter curves, or hardcoded latencies.
 */
export function normalizePhysicsSnapshot(
  raw: unknown,
  endpointUsed: string,
): PhysicsSnapshot | null {
  const obj = asObj(raw);
  if (obj.ok === false) return null;

  const rawSlots = Array.isArray(obj.slots) ? obj.slots : [];
  const rawActiveArr = Array.isArray(obj.active) ? obj.active : [];
  const blockObj = asObj(obj.block ?? (typeof obj.activeSlot === "object" ? obj.activeSlot : null));

  const parsedSlots: PhysicsSlotSnapshot[] = [];
  const seen = new Set<number>();

  const pushUnique = (snap: PhysicsSlotSnapshot | null) => {
    if (!snap || seen.has(snap.slot)) return;
    seen.add(snap.slot);
    parsedSlots.push(snap);
  };

  if (Object.keys(blockObj).length > 0) {
    pushUnique(parseSlotRecord(blockObj));
  }
  for (const item of rawSlots) {
    pushUnique(parseSlotRecord(item));
    if (parsedSlots.length >= 16) break;
  }
  for (const item of rawActiveArr) {
    pushUnique(parseSlotRecord(item));
    if (parsedSlots.length >= 16) break;
  }

  if (parsedSlots.length === 0) return null;

  const activeSlotHint = asPosInt(obj.active_slot ?? obj.activeSlot ?? obj.slot);
  const activeSlot =
    (activeSlotHint !== null ? parsedSlots.find((s) => s.slot === activeSlotHint) : null) ??
    parsedSlots[0];
  const slot = activeSlotHint ?? activeSlot.slot;

  const at = asPosInt(obj.at ?? obj.timestamp ?? obj.ts) ?? Date.now();
  const ringCapacity = asPosInt(obj.ring_capacity ?? obj.ringCapacity);
  const trackedSlots = asNonNegInt(obj.tracked_slots ?? obj.trackedSlots);

  const sumTurbine = parsedSlots.reduce((acc, s) => acc + s.turbineInSlot, 0);
  const sumRepair = parsedSlots.reduce((acc, s) => acc + s.repairInSlot, 0);
  const sumFec = parsedSlots.reduce((acc, s) => acc + s.fecRecoveredInSlot, 0);
  const sumCoding = parsedSlots.reduce(
    (acc, s) => acc + s.sets.reduce((inner, row) => inner + row.codingCount, 0),
    0,
  );
  const sumMidHits = parsedSlots.reduce((acc, s) => acc + s.verifyMidSlotHits, 0);
  const sumClosedSets = parsedSlots.reduce((acc, s) => acc + s.setsClosed, 0);

  const tvuShreds = asNonNegInt(obj.tvuShreds ?? obj.tvu_shreds) ?? sumTurbine;
  const codingShreds = asNonNegInt(obj.codingShreds ?? obj.coding_shreds) ?? sumCoding;
  const fecRecovered = asNonNegInt(obj.fecRecovered ?? obj.fec_recovered) ?? sumFec;
  const answered = asNonNegInt(obj.answered ?? obj.repair_shreds ?? obj.repairShreds) ?? sumRepair;
  const asked = asNonNegInt(obj.asked);
  const helpers = asNonNegInt(obj.helpers);
  const nodes = asNonNegInt(obj.nodes);
  const passed = asNonNegInt(obj.passed);
  const missed = asNonNegInt(obj.missed);
  const rttMs = asNonNegNum(obj.rtt ?? obj.rttMs ?? obj.rtt_ms);
  const verifyParallel = asNonNegInt(
    obj.verifyParallel ?? obj.verify_parallel ?? obj.verify_parallel_sigs,
  );
  const verifyMidSlotHits =
    asNonNegInt(obj.verifyMidSlotHits ?? obj.verify_mid_slot_hits) ?? sumMidHits;
  const shmPublished = asNonNegInt(obj.shmPublished ?? obj.shm_published);
  const bankHash = asStr(obj.bankHash ?? obj.bank_hash ?? blockObj.bankHash ?? blockObj.bank_hash);

  const explicitMidPct = asNonNegNum(obj.verifyMidSlotPct ?? obj.verify_mid_slot_pct);
  const verifyMidSlotPct =
    explicitMidPct !== null
      ? Math.round(Math.min(100, explicitMidPct) * 10) / 10
      : sumClosedSets > 0 && sumMidHits > 0
        ? Math.round(Math.min(100, (sumMidHits / sumClosedSets) * 100) * 10) / 10
        : null;

  const rawTiles = Array.isArray(obj.verifyTiles)
    ? obj.verifyTiles
    : Array.isArray(obj.verify_tiles)
      ? obj.verify_tiles
      : Array.isArray(obj.tiles)
        ? obj.tiles
        : null;

  const tiles =
    rawTiles && rawTiles.length > 0
      ? parseExplicitTiles(rawTiles)
      : aggregateTilesFromSlots(parsedSlots);

  const verifyWorkers =
    asPosInt(obj.verifyWorkers ?? obj.verify_workers) ?? (tiles.length > 0 ? tiles.length : null);

  const tilesAvgUs = avgPositive(tiles.map((t) => t.verifyUs));

  const pipeline = parsePipelineStages(obj.pipeline ?? obj.pipelineUs ?? obj.pipeline_us, activeSlot, {
    tvuShreds,
    answered,
    codingShreds,
    fecRecovered,
    verifyParallel,
    verifyWorkers,
    shmPublished,
    passed,
    tilesAvgUs,
  });

  const nonNullStageLatencies = pipeline
    .map((stage) => stage.latencyUs)
    .filter((v): v is number => v !== null && v > 0);
  const totalPipelineUs =
    nonNullStageLatencies.length > 0
      ? nonNullStageLatencies.reduce((sum, val) => sum + val, 0)
      : null;

  return {
    source: "physics",
    endpointUsed,
    at,
    slot,
    bankHash,
    nodes,
    passed,
    missed,
    rttMs,
    tvuShreds,
    codingShreds,
    fecRecovered,
    verifyWorkers,
    verifyParallel,
    verifyMidSlotHits,
    verifyMidSlotPct,
    shmPublished,
    asked,
    answered,
    helpers,
    ringCapacity,
    trackedSlots,
    activeSlot,
    recentSlots: parsedSlots.slice(0, 12),
    tiles,
    pipeline,
    totalPipelineUs,
  };
}

// === END PURE PHYSICS HELPERS ===

const DIRECT_BASE =
  (typeof process !== "undefined" && process.env.NEXT_PUBLIC_RPC_URL?.trim()) ||
  "https://rpc.bloodclient.app";
const PHYSICS_URL = `${DIRECT_BASE.replace(/\/+$/, "")}/v1/physics`;
const POLL_INTERVAL_MS = 1_200;

interface HoveredShred {
  setIndex: number;
  shredCol: number;
  globalShredIdx: number;
  origin: ShredOrigin;
  codingCount: number;
  recoveredInSet: number;
}

const ORIGIN_STYLE: Record<
  ShredOrigin,
  { label: string; fill: string; textClass: string }
> = {
  turbine: {
    label: "Turbine TVU",
    fill: "#f7f4f3",
    textClass: "text-bone",
  },
  repair: {
    label: "Repair Fetch",
    fill: "#fbbf24",
    textClass: "text-[#fbbf24]",
  },
  fec: {
    label: "RS-FEC GF(2^8)",
    fill: "#d3202b",
    textClass: "text-accent",
  },
  missing: {
    label: "Awaiting Shred",
    fill: "rgba(255, 255, 255, 0.06)",
    textClass: "text-white/45",
  },
};

function formatUs(us: number | null): string {
  if (us === null || !Number.isFinite(us) || us < 0) return "—";
  if (us >= 1000) return `${(us / 1000).toFixed(2)} ms`;
  return `${Math.round(us)} us`;
}

export function PhysicsClient(): React.JSX.Element {
  const [snapshot, setSnapshot] = useState<PhysicsSnapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [live, setLive] = useState(true);
  const [selectedSlotNum, setSelectedSlotNum] = useState<number | null>(null);
  const [hoveredShred, setHoveredShred] = useState<HoveredShred | null>(null);
  const [tileHistory, setTileHistory] = useState<Record<number, number[]>>({});

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const matrixMetaRef = useRef<{
    labelW: number;
    cellW: number;
    cellH: number;
    gap: number;
    topPad: number;
    rows: FecSetRow[];
  }>({
    labelW: 58,
    cellW: 16,
    cellH: 14,
    gap: 3,
    topPad: 24,
    rows: [],
  });

  const pollOnce = useCallback(async (signal?: AbortSignal) => {
    try {
      const res = await fetch(PHYSICS_URL, {
        signal,
        cache: "no-store",
      });
      if (!res.ok) {
        throw new Error(`/v1/physics returned HTTP ${res.status}.`);
      }
      const json = (await res.json()) as unknown;
      const data = normalizePhysicsSnapshot(json, PHYSICS_URL);
      if (!data) {
        setSnapshot(null);
        setError("Waiting for live SlotPhysics stream — /v1/physics returned no active slots yet.");
        return;
      }

      setSnapshot(data);
      setError(null);
      setTileHistory((prevHist) => {
        const next: Record<number, number[]> = { ...prevHist };
        for (const tile of data.tiles) {
          if (tile.verifyUs === null || tile.verifyUs <= 0) continue;
          const arr = next[tile.tileId] ? [...next[tile.tileId], tile.verifyUs] : [tile.verifyUs];
          next[tile.tileId] = arr.slice(-24);
        }
        return next;
      });
    } catch (err: unknown) {
      if (signal?.aborted) return;
      setSnapshot(null);
      setError(
        err instanceof Error
          ? err.message
          : "Unable to reach /v1/physics live SlotPhysics endpoint.",
      );
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void pollOnce(controller.signal);
    if (!live) return () => controller.abort();

    const timer = setInterval(() => {
      void pollOnce(controller.signal);
    }, POLL_INTERVAL_MS);

    return () => {
      clearInterval(timer);
      controller.abort();
    };
  }, [live, pollOnce]);

  const viewedSlot = useMemo<PhysicsSlotSnapshot | null>(() => {
    if (!snapshot) return null;
    if (selectedSlotNum === null) return snapshot.activeSlot;
    return (
      snapshot.recentSlots.find((s) => s.slot === selectedSlotNum) ?? snapshot.activeSlot
    );
  }, [snapshot, selectedSlotNum]);

  // Animated 32xN FEC Shred Matrix Canvas (strictly driven by live /v1/physics FEC sets)
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !viewedSlot || viewedSlot.sets.length === 0) return;

    const rows = viewedSlot.sets.slice(0, 32);
    const reducedMotion =
      typeof window !== "undefined" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    let rafId = 0;

    const draw = (timeMs: number) => {
      const parentWidth = canvas.parentElement?.clientWidth ?? 880;
      const cssW = Math.max(540, parentWidth);
      const labelW = 62;
      const parityW = 78;
      const gap = 3;
      const usableW = cssW - labelW - parityW - 12;
      const cellW = Math.max(
        10,
        Math.floor((usableW - gap * (SHREDS_PER_FEC_SET - 1)) / SHREDS_PER_FEC_SET),
      );
      const cellH = Math.max(12, Math.min(16, cellW - 1));
      const topPad = 26;
      const bottomPad = 10;
      const cssH = topPad + rows.length * (cellH + gap) + bottomPad;

      const dpr = Math.min(2, window.devicePixelRatio || 1);
      if (canvas.width !== Math.round(cssW * dpr) || canvas.height !== Math.round(cssH * dpr)) {
        canvas.width = Math.round(cssW * dpr);
        canvas.height = Math.round(cssH * dpr);
        canvas.style.width = `${cssW}px`;
        canvas.style.height = `${cssH}px`;
      }

      matrixMetaRef.current = { labelW, cellW, cellH, gap, topPad, rows };

      const ctx = canvas.getContext("2d");
      if (!ctx) return;

      ctx.save();
      ctx.scale(dpr, dpr);
      ctx.clearRect(0, 0, cssW, cssH);

      ctx.fillStyle = "#08080a";
      ctx.fillRect(0, 0, cssW, cssH);

      ctx.font = '600 12px "Red Hat Mono", ui-monospace, monospace';
      ctx.fillStyle = "rgba(247, 244, 243, 0.48)";
      ctx.textBaseline = "middle";
      ctx.textAlign = "left";
      ctx.fillText("FEC SET", 8, 13);

      ctx.textAlign = "center";
      for (const col of [0, 7, 15, 23, 31]) {
        const cx = labelW + col * (cellW + gap) + cellW / 2;
        ctx.fillText(String(col).padStart(2, "0"), cx, 13);
      }

      const parityStartX = labelW + SHREDS_PER_FEC_SET * (cellW + gap) + 8;
      ctx.textAlign = "left";
      ctx.fillText("PARITY", parityStartX, 13);

      ctx.fillStyle = "rgba(255, 255, 255, 0.08)";
      ctx.fillRect(0, topPad - 4, cssW, 1);

      const pulsePhase = reducedMotion ? 0.65 : 0.55 + 0.45 * Math.sin(timeMs / 260);

      for (let r = 0; r < rows.length; r++) {
        const row = rows[r];
        const y = topPad + r * (cellH + gap);

        ctx.textAlign = "left";
        ctx.font = '500 12px "Red Hat Mono", ui-monospace, monospace';
        ctx.fillStyle = row.recoveredCount > 0 ? "#ff6f68" : "rgba(247, 244, 243, 0.55)";
        ctx.fillText(`S${String(row.setIndex).padStart(2, "0")}`, 8, y + cellH / 2);

        for (let c = 0; c < SHREDS_PER_FEC_SET; c++) {
          const x = labelW + c * (cellW + gap);
          const origin = row.shreds[c] ?? "missing";
          const isHovered =
            hoveredShred !== null &&
            hoveredShred.setIndex === row.setIndex &&
            hoveredShred.shredCol === c;

          if (origin === "turbine") {
            ctx.fillStyle = "rgba(247, 244, 243, 0.88)";
            ctx.fillRect(x, y, cellW, cellH);
          } else if (origin === "repair") {
            ctx.fillStyle = "#fbbf24";
            ctx.fillRect(x, y, cellW, cellH);
          } else if (origin === "fec") {
            const alpha = 0.72 + pulsePhase * 0.28;
            ctx.fillStyle = `rgba(211, 32, 43, ${alpha.toFixed(3)})`;
            ctx.fillRect(x, y, cellW, cellH);

            ctx.strokeStyle = `rgba(255, 111, 104, ${(0.4 + pulsePhase * 0.6).toFixed(3)})`;
            ctx.lineWidth = 1;
            ctx.strokeRect(x + 0.5, y + 0.5, cellW - 1, cellH - 1);
          } else {
            ctx.fillStyle = "rgba(255, 255, 255, 0.055)";
            ctx.fillRect(x, y, cellW, cellH);
          }

          if (isHovered) {
            ctx.strokeStyle = "#ffffff";
            ctx.lineWidth = 1.5;
            ctx.strokeRect(x + 0.75, y + 0.75, cellW - 1.5, cellH - 1.5);
          }
        }

        const barW = Math.max(24, parityW - 40);
        const fillW = Math.round((Math.min(32, row.codingCount) / 32) * barW);
        ctx.fillStyle = "rgba(255, 255, 255, 0.07)";
        ctx.fillRect(parityStartX, y + Math.floor((cellH - 5) / 2), barW, 5);
        if (fillW > 0) {
          ctx.fillStyle = row.recoveredCount > 0 ? "#d3202b" : "rgba(247, 244, 243, 0.42)";
          ctx.fillRect(parityStartX, y + Math.floor((cellH - 5) / 2), fillW, 5);
        }

        ctx.textAlign = "right";
        ctx.font = '500 12px "Red Hat Mono", ui-monospace, monospace';
        ctx.fillStyle = row.recoveredCount > 0 ? "#ff6f68" : "rgba(247, 244, 243, 0.48)";
        ctx.fillText(
          row.recoveredCount > 0 ? `+${row.recoveredCount}` : `${row.codingCount}`,
          cssW - 8,
          y + cellH / 2,
        );
      }

      ctx.restore();

      const hasFecCells = rows.some((r) => r.recoveredCount > 0);
      if (hasFecCells && !reducedMotion) {
        rafId = requestAnimationFrame(draw);
      }
    };

    rafId = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(rafId);
  }, [viewedSlot, hoveredShred]);

  const handleCanvasMove = useCallback((event: React.MouseEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const y = event.clientY - rect.top;
    const meta = matrixMetaRef.current;
    const col = Math.floor((x - meta.labelW) / (meta.cellW + meta.gap));
    const rowIdx = Math.floor((y - meta.topPad) / (meta.cellH + meta.gap));
    if (
      col >= 0 &&
      col < SHREDS_PER_FEC_SET &&
      rowIdx >= 0 &&
      rowIdx < meta.rows.length
    ) {
      const row = meta.rows[rowIdx];
      setHoveredShred({
        setIndex: row.setIndex,
        shredCol: col,
        globalShredIdx: row.setIndex * SHREDS_PER_FEC_SET + col,
        origin: row.shreds[col] ?? "missing",
        codingCount: row.codingCount,
        recoveredInSet: row.recoveredCount,
      });
    } else {
      setHoveredShred(null);
    }
  }, []);

  const kpiItems = useMemo<ExplorerMetricItem[]>(() => {
    if (!snapshot) return [];
    return [
      {
        label: "Active Slot",
        value: (
          <Link
            href={`/explorer/block/${snapshot.slot}`}
            className="transition-colors hover:text-accent hover:underline"
          >
            {count(snapshot.slot)}
          </Link>
        ),
        sub: snapshot.activeSlot.leader
          ? `${snapshot.activeSlot.leaderClient ?? "Validator"} · ${short(snapshot.activeSlot.leader, 4)}`
          : snapshot.trackedSlots !== null
            ? `${count(snapshot.trackedSlots)} slots in ring`
            : snapshot.activeSlot.phase,
      },
      {
        label: "TVU Shreds",
        value: count(snapshot.tvuShreds),
        sub: `${count(snapshot.codingShreds)} coding parity`,
      },
      {
        label: "RS-FEC Reconstructed",
        value: count(snapshot.fecRecovered),
        tone: snapshot.fecRecovered > 0 ? "text-accent" : "text-bone",
        sub: `GF(2^8) · ${count(snapshot.answered)} repair`,
      },
      {
        label: "Verify Mid-Slot",
        value:
          snapshot.verifyMidSlotPct !== null
            ? `${snapshot.verifyMidSlotPct.toFixed(1)}%`
            : `${count(snapshot.verifyMidSlotHits)} hits`,
        tone:
          snapshot.verifyMidSlotPct !== null && snapshot.verifyMidSlotPct >= 75
            ? "text-up"
            : "text-bone",
        sub:
          snapshot.verifyParallel !== null
            ? `${count(snapshot.verifyParallel)} parallel sigs`
            : `${count(snapshot.verifyMidSlotHits)} mid-slot hits`,
      },
      {
        label: "/dev/shm BSHM v3",
        value:
          snapshot.shmPublished !== null
            ? count(snapshot.shmPublished)
            : formatUs(snapshot.activeSlot.bshmPubUs),
        sub:
          snapshot.verifyWorkers !== null
            ? `${snapshot.verifyWorkers} verify tiles${snapshot.rttMs !== null ? ` · ${snapshot.rttMs.toFixed(1)} ms RTT` : ""}`
            : "Zero-copy shared ring",
      },
    ];
  }, [snapshot]);

  const maxStageUs = useMemo(() => {
    if (!snapshot) return 1;
    const vals = snapshot.pipeline
      .map((s) => s.latencyUs)
      .filter((v): v is number => v !== null && v > 0);
    return vals.length > 0 ? Math.max(...vals) : 1;
  }, [snapshot]);

  return (
    <div className="space-y-5">
      {/* Header Bar */}
      <section className="flex flex-col gap-3 border-b border-white/10 pb-4 md:flex-row md:items-end md:justify-between">
        <div>
          <p className="font-mono text-[12px] font-semibold uppercase tracking-[0.12em] text-accent">
            Blood Bare-Metal Telemetry
          </p>
          <h1 className="mt-1 font-display text-[28px] leading-none tracking-[-0.03em] text-bone sm:text-[34px]">
            Mainnet Shred &amp; Verify-Tile Observatory
          </h1>
          <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-[12px] text-white/55">
            <span>
              Feed:{" "}
              <span className={snapshot ? "text-up" : "text-white/60"}>
                {snapshot ? "/v1/physics live" : "Waiting for /v1/physics"}
              </span>
            </span>
            <span aria-hidden className="text-white/25">
              ·
            </span>
            <span>GF(2^8) Reed-Solomon 32+32</span>
            <span aria-hidden className="text-white/25">
              ·
            </span>
            <span>BSHM v3 Zero-Copy Ring</span>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setLive((v) => !v)}
            className="inline-flex h-8 items-center gap-1.5 rounded-[8px] border border-white/15 bg-panel px-3 text-[12.5px] font-semibold text-bone transition-colors hover:border-blood/60 hover:bg-blood/15"
          >
            {live ? (
              <Pause size={13} weight="bold" aria-hidden />
            ) : (
              <Play size={13} weight="bold" aria-hidden />
            )}
            <span>{live ? "Pause Stream" : "Resume Stream"}</span>
          </button>
          <button
            type="button"
            onClick={() => void pollOnce()}
            className="inline-flex h-8 items-center gap-1.5 rounded-[8px] border border-white/15 bg-panel px-3 text-[12.5px] font-semibold text-white/80 transition-colors hover:border-white/30 hover:text-white"
          >
            <ArrowClockwise size={13} weight="bold" aria-hidden />
            <span>Refresh</span>
          </button>
          <Link
            href="/trace"
            className="inline-flex h-8 items-center gap-1.5 rounded-[8px] border border-blood/50 bg-blood/15 px-3 text-[12.5px] font-semibold text-bone transition-colors hover:bg-blood hover:text-white"
          >
            <span>sBPF Debugger</span>
            <ArrowUpRight size={13} weight="bold" aria-hidden />
          </Link>
        </div>
      </section>

      {!snapshot ? (
        <ExplorerSection
          title="Live SlotPhysics Telemetry"
          right={<span className="font-mono text-[12px] text-white/55">GET /v1/physics</span>}
        >
          <div className="px-5 py-12 text-center">
            <p className="font-mono text-[15px] font-semibold text-bone">
              Waiting for live SlotPhysics stream
            </p>
            <p className="mx-auto mt-2 max-w-[62ch] text-[13px] leading-relaxed text-white/55">
              This observatory displays strictly live{" "}
              <code className="font-mono text-bone">/v1/physics</code> FEC bitmaps, GF(2^8)
              RS-FEC recoveries, and Verify-Tile measurements from the Blood bare-metal node.
              Zero synthetic slots or placeholder timings are rendered when the stream is empty.
            </p>
            {error && (
              <p className="mt-3 font-mono text-[12px] text-[#fbbf24]">{error}</p>
            )}
          </div>
        </ExplorerSection>
      ) : (
        <>
          {/* Top KPI Strip */}
          <ExplorerMetricStrip items={kpiItems} />

          {/* Microsecond Pipeline Strip */}
          <ExplorerSection
            title="Microsecond Ingest-to-Stream Pipeline"
            right={
              <span className="font-mono text-[12px] tabular-nums text-bone">
                Total {formatUs(snapshot.totalPipelineUs)}
              </span>
            }
          >
            <div className="grid grid-cols-1 gap-px bg-white/10 sm:grid-cols-2 lg:grid-cols-6">
              {snapshot.pipeline.map((stage, idx) => {
                const pct =
                  stage.latencyUs !== null && stage.latencyUs > 0
                    ? Math.max(8, Math.round((stage.latencyUs / maxStageUs) * 100))
                    : 0;
                const barColor =
                  stage.accent === "crimson"
                    ? "bg-blood"
                    : stage.accent === "amber"
                      ? "bg-[#fbbf24]"
                      : stage.accent === "up"
                        ? "bg-up"
                        : "bg-bone/75";
                const valueColor =
                  stage.latencyUs === null
                    ? "text-white/45"
                    : stage.accent === "crimson"
                      ? "text-accent"
                      : stage.accent === "amber"
                        ? "text-[#fbbf24]"
                        : stage.accent === "up"
                          ? "text-up"
                          : "text-bone";

                return (
                  <div
                    key={stage.id}
                    className="relative flex flex-col justify-between bg-panel px-4 py-3.5"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-mono text-[12px] font-semibold text-white/45">
                        0{idx + 1}
                      </span>
                      {idx < 5 && (
                        <ArrowRight
                          size={12}
                          weight="bold"
                          aria-hidden
                          className="hidden text-white/30 lg:block"
                        />
                      )}
                    </div>

                    <div className="mt-2">
                      <p className="text-[13px] font-semibold text-bone">{stage.label}</p>
                      <p className="font-mono text-[12px] text-white/45">{stage.sublabel}</p>
                    </div>

                    <div className="mt-3">
                      <p
                        className={`font-mono text-[18px] font-bold tabular-nums leading-none ${valueColor}`}
                      >
                        {formatUs(stage.latencyUs)}
                      </p>
                      <div className="mt-2 h-[5px] w-full bg-white/[0.07]">
                        {pct > 0 && <div className={`h-full ${barColor}`} style={{ width: `${pct}%` }} />}
                      </div>
                      <p className="mt-1.5 truncate font-mono text-[12px] tabular-nums text-white/55">
                        {stage.throughput}
                      </p>
                    </div>
                  </div>
                );
              })}
            </div>
          </ExplorerSection>

          {/* Main Split: 32xN FEC Shred Matrix + Verify Tile Core Lanes */}
          <div className="grid gap-5 xl:grid-cols-[minmax(0,1.45fr)_minmax(0,1fr)]">
            {/* 32xN Live FEC Shred Matrix */}
            <ExplorerSection
              title={
                <span className="flex items-baseline gap-2">
                  <span>32×N Live FEC Shred Matrix</span>
                  {viewedSlot && (
                    <span className="font-mono text-[12px] font-medium tabular-nums text-white/55">
                      Slot {count(viewedSlot.slot)} · {viewedSlot.sets.length} sets
                    </span>
                  )}
                </span>
              }
              right={
                <div className="flex flex-wrap items-center gap-x-4 gap-y-1 font-mono text-[12px]">
                  <span className="inline-flex items-center gap-1.5 text-bone">
                    <span aria-hidden className="inline-block size-2.5 bg-bone/90" />
                    Turbine
                  </span>
                  <span className="inline-flex items-center gap-1.5 text-[#fbbf24]">
                    <span aria-hidden className="inline-block size-2.5 bg-[#fbbf24]" />
                    Repair
                  </span>
                  <span className="inline-flex items-center gap-1.5 text-accent">
                    <span aria-hidden className="inline-block size-2.5 bg-blood" />
                    RS-FEC GF(2^8)
                  </span>
                </div>
              }
            >
              {/* Interactive Slot Selector Strip */}
              {snapshot.recentSlots.length > 0 && (
                <div className="flex items-center gap-1.5 overflow-x-auto border-b border-white/10 bg-white/[0.015] px-3.5 py-2 [scrollbar-width:thin]">
                  <button
                    type="button"
                    onClick={() => setSelectedSlotNum(null)}
                    className={`h-7 shrink-0 rounded-[6px] border px-2.5 font-mono text-[12px] font-semibold transition-colors ${
                      selectedSlotNum === null
                        ? "border-blood bg-blood text-white"
                        : "border-white/12 bg-panel text-white/70 hover:border-white/30 hover:text-white"
                    }`}
                  >
                    LIVE HEAD
                  </button>
                  {snapshot.recentSlots.map((s) => {
                    const active = selectedSlotNum === s.slot;
                    return (
                      <button
                        key={s.slot}
                        type="button"
                        onClick={() => setSelectedSlotNum(s.slot)}
                        className={`h-7 shrink-0 rounded-[6px] border px-2.5 font-mono text-[12px] tabular-nums transition-colors ${
                          active
                            ? "border-accent/70 bg-blood/20 text-bone"
                            : "border-white/10 bg-panel text-white/60 hover:border-white/25 hover:text-white"
                        }`}
                      >
                        {count(s.slot)}
                        {s.fecRecoveredInSlot > 0 ? ` (+${s.fecRecoveredInSlot} FEC)` : ""}
                      </button>
                    );
                  })}
                </div>
              )}

              {/* Matrix Canvas */}
              {viewedSlot && viewedSlot.sets.length > 0 ? (
                <div className="overflow-x-auto bg-[#08080a] p-3">
                  <canvas
                    ref={canvasRef}
                    onMouseMove={handleCanvasMove}
                    onMouseLeave={() => setHoveredShred(null)}
                    className="block w-full cursor-crosshair"
                    role="img"
                    aria-label="Live 32 by N mainnet FEC shred matrix showing Turbine, Repair, and GF(2^8) RS-FEC reconstructed shreds"
                  />
                </div>
              ) : (
                <div className="bg-[#08080a] px-4 py-10 text-center font-mono text-[12px] text-white/55">
                  No per-FEC-set shred bitmaps reported for slot{" "}
                  {viewedSlot ? count(viewedSlot.slot) : "—"} yet.
                </div>
              )}

              {/* Matrix Telemetry Footer */}
              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-white/10 bg-white/[0.015] px-4 py-2.5 font-mono text-[12px] tabular-nums">
                {hoveredShred ? (
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                    <span className="text-bone">
                      Set #{hoveredShred.setIndex} · Shred #{hoveredShred.shredCol} (idx{" "}
                      {hoveredShred.globalShredIdx})
                    </span>
                    <span className={ORIGIN_STYLE[hoveredShred.origin].textClass}>
                      {ORIGIN_STYLE[hoveredShred.origin].label}
                    </span>
                    <span className="text-white/50">
                      Coding parity {hoveredShred.codingCount}/32 · Recovered{" "}
                      {hoveredShred.recoveredInSet}
                    </span>
                  </div>
                ) : viewedSlot ? (
                  <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-white/60">
                    <span>
                      Shreds{" "}
                      <strong className="font-semibold text-bone">
                        {count(viewedSlot.shredsReceived)}
                        {viewedSlot.shredsTotal > 0 ? `/${count(viewedSlot.shredsTotal)}` : ""}
                      </strong>
                    </span>
                    <span>
                      Repair{" "}
                      <strong className="font-semibold text-[#fbbf24]">
                        {count(viewedSlot.repairInSlot)}
                      </strong>
                    </span>
                    <span>
                      RS-FEC{" "}
                      <strong className="font-semibold text-accent">
                        {count(viewedSlot.fecRecoveredInSlot)}
                      </strong>
                    </span>
                    <span>
                      Tx{" "}
                      <strong className="font-semibold text-bone">
                        {count(viewedSlot.transactions)}
                      </strong>
                    </span>
                    {viewedSlot.signatures !== null && (
                      <span>
                        Sigs{" "}
                        <strong className="font-semibold text-bone">
                          {viewedSlot.checked !== null ? count(viewedSlot.checked) : "—"}/
                          {count(viewedSlot.signatures)}
                        </strong>
                      </span>
                    )}
                  </div>
                ) : null}

                {viewedSlot && (
                  <Link
                    href={`/explorer/block/${viewedSlot.slot}`}
                    className="inline-flex items-center gap-1 font-sans text-[12px] font-semibold text-accent transition-colors hover:text-white"
                  >
                    <span>Inspect Block</span>
                    <ArrowUpRight size={12} weight="bold" aria-hidden />
                  </Link>
                )}
              </div>
            </ExplorerSection>

            {/* Parallel Verify Tile Core Lanes (Strictly Live Tile Data) */}
            <ExplorerSection
              title="Verify Tile Core Lanes"
              right={
                <span className="font-mono text-[12px] tabular-nums text-white/60">
                  {snapshot.verifyParallel !== null
                    ? `${count(snapshot.verifyParallel)} total sigs`
                    : `${snapshot.tiles.length} active tiles`}
                </span>
              }
            >
              {snapshot.tiles.length > 0 ? (
                <div className="divide-y divide-white/[0.08]">
                  {snapshot.tiles.map((tile) => {
                    const hist = tileHistory[tile.tileId] ?? (tile.verifyUs !== null ? [tile.verifyUs] : []);
                    const maxHist = hist.length > 0 ? Math.max(1, ...hist) : 1;
                    return (
                      <div key={tile.tileId} className="px-4 py-3.5">
                        <div className="flex items-center justify-between gap-3">
                          <div className="flex items-baseline gap-2.5">
                            <span className="font-display text-[16px] font-bold text-bone">
                              {tile.name}
                            </span>
                            <span className="font-mono text-[12px] uppercase text-white/45">
                              Ed25519 Core {tile.tileId}
                            </span>
                          </div>
                          <div className="flex items-baseline gap-3 font-mono text-[12px] tabular-nums">
                            <span className={tile.active ? "text-up" : "text-white/40"}>
                              {tile.active ? "ACTIVE" : "IDLE"}
                            </span>
                            <span className="font-semibold text-bone">
                              {formatUs(tile.verifyUs)}
                            </span>
                          </div>
                        </div>

                        <dl className="mt-3 grid grid-cols-3 gap-px overflow-hidden rounded-[8px] border border-white/10 bg-white/10 font-mono text-[12px] tabular-nums">
                          <div className="bg-[#09090b] px-2.5 py-2">
                            <dt className="text-[12px] text-white/45">Mid-Slot Hit</dt>
                            <dd className="mt-0.5 text-[14px] font-bold text-up">
                              {tile.midSlotHitPct !== null
                                ? `${tile.midSlotHitPct.toFixed(1)}%`
                                : "—"}
                            </dd>
                          </div>
                          <div className="bg-[#09090b] px-2.5 py-2">
                            <dt className="text-[12px] text-white/45">Verified</dt>
                            <dd className="mt-0.5 text-[14px] font-bold text-bone">
                              {tile.verifiedSigs !== null
                                ? count(tile.verifiedSigs)
                                : `${count(tile.verifiedSets)} sets`}
                            </dd>
                          </div>
                          <div className="bg-[#09090b] px-2.5 py-2">
                            <dt className="text-[12px] text-white/45">Core Load</dt>
                            <dd className="mt-0.5 text-[14px] font-bold text-accent">
                              {tile.utilizationPct !== null ? `${tile.utilizationPct}%` : "—"}
                            </dd>
                          </div>
                        </dl>

                        {hist.length > 0 && (
                          <div className="mt-3 flex items-center justify-between gap-3">
                            <span className="font-mono text-[12px] text-white/45">
                              Live verify latency history ({hist.length} samples)
                            </span>
                            <div
                              aria-label={`${tile.name} recent verification microseconds`}
                              className="flex h-6 w-28 shrink-0 items-end gap-[2px] border-b border-white/10 pb-0.5"
                            >
                              {hist.map((val, idx) => {
                                const hPct = Math.max(14, Math.round((val / maxHist) * 100));
                                return (
                                  <span
                                    key={idx}
                                    className={`flex-1 ${
                                      idx === hist.length - 1 ? "bg-accent" : "bg-white/30"
                                    }`}
                                    style={{ height: `${hPct}%` }}
                                  />
                                );
                              })}
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              ) : (
                <div className="px-4 py-8 text-center font-mono text-[12px] text-white/55">
                  No per-tile verify telemetry reported in the current /v1/physics payload.
                </div>
              )}

              {/* Ring & Bank Hash Footer */}
              <div className="border-t border-white/10 bg-white/[0.015] px-4 py-3 font-mono text-[12px] text-white/55">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span>
                    Ring tracked:{" "}
                    {snapshot.trackedSlots !== null
                      ? `${count(snapshot.trackedSlots)}/${snapshot.ringCapacity ?? "—"}`
                      : `${snapshot.recentSlots.length} slots`}
                  </span>
                  <span>
                    Repair answered: {count(snapshot.answered)}
                    {snapshot.asked !== null ? ` / ${count(snapshot.asked)} asked` : ""}
                  </span>
                </div>
                {snapshot.bankHash && (
                  <p className="mt-1.5 truncate text-[12px] text-white/50">
                    Bank Hash: <span className="text-bone/80">{snapshot.bankHash}</span>
                  </p>
                )}
              </div>
            </ExplorerSection>
          </div>
        </>
      )}
    </div>
  );
}
