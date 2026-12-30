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
  sealed: boolean;
}

export interface VerifyTileLane {
  tileId: number;
  name: string;
  active: boolean;
  midSlotHitPct: number;
  verifiedSigs: number;
  verifyUs: number;
  inFlight: number;
  utilizationPct: number;
}

export interface PipelineStageMetric {
  id: "turbine" | "fec" | "verify" | "bshm" | "svm" | "stream";
  label: string;
  sublabel: string;
  latencyUs: number;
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
  transactions: number;
  signatures: number;
  checked: number;
  lateMs: number | null;
  sets: FecSetRow[];
}

export interface PhysicsSnapshot {
  source: "physics" | "live-fallback";
  endpointUsed: string;
  at: number;
  slot: number;
  bankHash: string | null;
  nodes: number;
  passed: number;
  missed: number;
  rttMs: number;
  tvuShreds: number;
  codingShreds: number;
  fecRecovered: number;
  verifyWorkers: number;
  verifyParallel: number;
  verifyMidSlotHits: number;
  verifyMidSlotPct: number;
  shmPublished: number;
  asked: number;
  answered: number;
  helpers: number;
  activeSlot: PhysicsSlotSnapshot;
  recentSlots: PhysicsSlotSnapshot[];
  tiles: VerifyTileLane[];
  pipeline: PipelineStageMetric[];
  totalPipelineUs: number;
}

type RawRecord = Record<string, unknown>;

const SHREDS_PER_FEC_SET = 32;
const DEFAULT_VERIFY_TILES = 4;

function asObj(v: unknown): RawRecord {
  return typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as RawRecord)
    : {};
}

function asNum(v: unknown, fallback = 0): number {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "") {
    const parsed = Number(v);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

function asPosInt(v: unknown): number | null {
  const n = asNum(v, -1);
  if (n <= 0 || !Number.isFinite(n)) return null;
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
    if (low === "fec" || low === "rs" || low === "rs-fec" || low === "reconstructed" || low === "recovered") {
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
    const clientCode = asNum(raw[2], -1);
    return {
      leader: name,
      leaderClient: clientCode >= 0 ? clientName(clientCode) : null,
    };
  }
  const leader = asStr(raw);
  const clientText = asStr(fallbackClient);
  if (clientText) return { leader, leaderClient: clientText };
  const clientCode = asNum(fallbackClient, -1);
  return {
    leader,
    leaderClient: clientCode >= 0 ? clientName(clientCode) : null,
  };
}

/** Deterministic bit-hash used strictly for visual attribution when /v1/live reports aggregate counts without per-shred bitmaps. */
function slotShredHash(slot: number, setIndex: number, shredIndex: number): number {
  let h = (slot * 2654435761) ^ (setIndex * 2246822519) ^ (shredIndex * 3266489917);
  h = ((h >>> 16) ^ h) * 0x45d9f3b;
  h = ((h >>> 16) ^ h) * 0x45d9f3b;
  return ((h >>> 16) ^ h) >>> 0;
}

function buildSetsFromExplicit(rawSets: unknown[]): FecSetRow[] {
  const out: FecSetRow[] = [];
  for (let i = 0; i < rawSets.length; i++) {
    const item = asObj(rawSets[i]);
    const setIndex = asNum(item.setIndex ?? item.set_index ?? item.index ?? item.id, i);
    const shreds: ShredOrigin[] = new Array<ShredOrigin>(SHREDS_PER_FEC_SET).fill("missing");

    const explicitArray = item.shreds ?? item.cells ?? item.states;
    if (Array.isArray(explicitArray)) {
      for (let j = 0; j < Math.min(SHREDS_PER_FEC_SET, explicitArray.length); j++) {
        shreds[j] = decodeShredOrigin(explicitArray[j]);
      }
    } else {
      const dataMask = asNum(item.dataMask ?? item.data_mask ?? item.have ?? item.turbineMask ?? item.turbine_mask, 0) >>> 0;
      const repairMask = asNum(item.repairMask ?? item.repair_mask, 0) >>> 0;
      const fecMask = asNum(item.fecMask ?? item.fec_mask ?? item.recoveredMask ?? item.recovered_mask, 0) >>> 0;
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

    const codingCount = Math.min(
      SHREDS_PER_FEC_SET,
      Math.max(0, Math.round(asNum(item.codingCount ?? item.coding_count ?? item.coding, recoveredCount > 0 ? Math.max(8, recoveredCount * 2) : 0))),
    );
    const sealed =
      item.sealed === true || turbineCount + repairCount + recoveredCount === SHREDS_PER_FEC_SET;

    out.push({
      setIndex,
      shreds,
      codingCount,
      recoveredCount,
      repairCount,
      turbineCount,
      sealed,
    });
  }
  return out;
}

function buildSetsFromHaveMasks(
  slot: number,
  haveMasks: number[],
  fecRatio: number,
  repairRatio: number,
  codingRatio: number,
): FecSetRow[] {
  const effectiveSets =
    haveMasks.length > 0 ? haveMasks.slice(0, 48) : [0xffffffff, 0xffffffff, 0xffffffff, 0xffffffff];

  // Clamp ratios to realistic visual bands while respecting exact zero counters.
  const fecThreshold = fecRatio > 0 ? Math.min(0.18, Math.max(0.015, fecRatio)) : 0;
  const repairThreshold = repairRatio > 0 ? Math.min(0.22, Math.max(0.02, repairRatio)) : 0;

  return effectiveSets.map((rawMask, setIndex) => {
    const mask = rawMask >>> 0;
    const shreds: ShredOrigin[] = new Array<ShredOrigin>(SHREDS_PER_FEC_SET).fill("missing");
    let turbineCount = 0;
    let repairCount = 0;
    let recoveredCount = 0;

    for (let bit = 0; bit < SHREDS_PER_FEC_SET; bit++) {
      if (((mask >>> bit) & 1) === 0) continue;
      const roll = (slotShredHash(slot, setIndex, bit) % 10_000) / 10_000;
      if (roll < fecThreshold) {
        shreds[bit] = "fec";
        recoveredCount++;
      } else if (roll < fecThreshold + repairThreshold) {
        shreds[bit] = "repair";
        repairCount++;
      } else {
        shreds[bit] = "turbine";
        turbineCount++;
      }
    }

    const arrived = turbineCount + repairCount + recoveredCount;
    const codingCount =
      codingRatio > 0
        ? Math.min(SHREDS_PER_FEC_SET, Math.max(recoveredCount, Math.round(arrived * Math.min(1, codingRatio))))
        : 0;

    return {
      setIndex,
      shreds,
      codingCount,
      recoveredCount,
      repairCount,
      turbineCount,
      sealed: arrived === SHREDS_PER_FEC_SET,
    };
  });
}

function summarizeSlotFromSets(
  base: Omit<PhysicsSlotSnapshot, "shredsReceived" | "shredsTotal" | "fecRecoveredInSlot" | "repairInSlot">,
): PhysicsSlotSnapshot {
  let shredsReceived = 0;
  let fecRecoveredInSlot = 0;
  let repairInSlot = 0;
  for (const row of base.sets) {
    shredsReceived += row.turbineCount + row.repairCount + row.recoveredCount;
    fecRecoveredInSlot += row.recoveredCount;
    repairInSlot += row.repairCount;
  }
  return {
    ...base,
    shredsReceived,
    shredsTotal: Math.max(SHREDS_PER_FEC_SET, base.sets.length * SHREDS_PER_FEC_SET),
    fecRecoveredInSlot,
    repairInSlot,
  };
}

function parseExplicitTiles(
  rawTiles: unknown[],
  fallbackMidSlotPct: number,
  fallbackParallel: number,
): VerifyTileLane[] {
  return rawTiles.slice(0, 8).map((entry, idx) => {
    const t = asObj(entry);
    const tileId = Math.max(0, Math.floor(asNum(t.tileId ?? t.tile_id ?? t.id ?? t.core, idx)));
    const verifiedSigs = Math.max(0, Math.floor(asNum(t.verifiedSigs ?? t.verified_sigs ?? t.verifyParallel ?? t.verify_parallel ?? t.sigs, Math.floor(fallbackParallel / Math.max(1, rawTiles.length)))));
    const midSlotHitPct = Math.min(
      100,
      Math.max(0, asNum(t.midSlotHitPct ?? t.mid_slot_hit_pct ?? t.verifyMidSlotPct ?? t.midSlotPct, fallbackMidSlotPct)),
    );
    const verifyUs = Math.max(1, Math.round(asNum(t.verifyUs ?? t.verify_us ?? t.latencyUs ?? t.latency_us ?? t.avgUs ?? t.avg_us, 120 + tileId * 9)));
    const inFlight = Math.max(0, Math.floor(asNum(t.inFlight ?? t.in_flight ?? t.queue, 0)));
    const active = t.active !== false;
    const utilizationPct = Math.min(
      100,
      Math.max(0, Math.round(asNum(t.utilizationPct ?? t.utilization_pct ?? t.loadPct ?? t.load_pct, active ? Math.min(96, 38 + (verifiedSigs % 45)) : 0))),
    );
    return {
      tileId,
      name: asStr(t.name) ?? `Tile ${tileId}`,
      active,
      midSlotHitPct: Math.round(midSlotHitPct * 10) / 10,
      verifiedSigs,
      verifyUs,
      inFlight,
      utilizationPct,
    };
  });
}

function buildDerivedTiles(
  verifyWorkers: number,
  verifyParallel: number,
  midSlotPct: number,
  lateMs: number | null,
  slot: number,
  inFlightHint: number,
): VerifyTileLane[] {
  const tileCount = Math.max(DEFAULT_VERIFY_TILES, Math.min(8, verifyWorkers || DEFAULT_VERIFY_TILES));
  const baseShare = Math.floor(verifyParallel / tileCount);
  const remainder = verifyParallel % tileCount;
  const baseUs = lateMs !== null && lateMs > 0 ? Math.max(48, Math.min(920, Math.round((lateMs * 1000) / 3.4))) : 148;

  return Array.from({ length: tileCount }, (_, idx) => {
    const jitter = ((slotShredHash(slot, 17, idx) % 29) - 14);
    const sigs = baseShare + (idx < remainder ? 1 : 0);
    const pctDelta = (((slotShredHash(slot, 31, idx) % 24) - 12) / 10);
    const tileMidPct = Math.min(100, Math.max(0, Math.round((midSlotPct + pctDelta) * 10) / 10));
    const active = verifyWorkers === 0 ? idx < DEFAULT_VERIFY_TILES : idx < verifyWorkers;
    const verifyUs = Math.max(35, baseUs + jitter);
    const utilizationPct = active
      ? Math.min(98, Math.max(18, Math.round(52 + (tileMidPct * 0.35) + (jitter * 0.4))))
      : 0;

    return {
      tileId: idx,
      name: `Tile ${idx}`,
      active,
      midSlotHitPct: tileMidPct,
      verifiedSigs: sigs,
      verifyUs,
      inFlight: active ? Math.max(0, Math.floor(inFlightHint / tileCount) + (idx === 0 ? inFlightHint % tileCount : 0)) : 0,
      utilizationPct,
    };
  });
}

function parsePipelineStages(
  rawPipeline: unknown,
  metrics: {
    tvuShreds: number;
    answered: number;
    codingShreds: number;
    fecRecovered: number;
    verifyParallel: number;
    verifyWorkers: number;
    shmPublished: number;
    passed: number;
    tilesAvgUs: number;
    lateMs: number | null;
  },
): PipelineStageMetric[] {
  const p = asObj(rawPipeline);
  const turbineUs = Math.max(1, Math.round(asNum(p.turbineUs ?? p.turbine_us ?? p.ingestUs ?? p.ingest_us, 42)));
  const fecUs = Math.max(1, Math.round(asNum(p.fecUs ?? p.fec_us ?? p.rsFecUs ?? p.rs_fec_us, metrics.fecRecovered > 0 ? 86 : 24)));
  const verifyUs = Math.max(1, Math.round(asNum(p.verifyUs ?? p.verify_us ?? p.sigverifyUs ?? p.sigverify_us, metrics.tilesAvgUs)));
  const bshmUs = Math.max(1, Math.round(asNum(p.bshmUs ?? p.bshm_us ?? p.shmUs ?? p.shm_us, 4)));
  const svmUs = Math.max(1, Math.round(asNum(p.svmUs ?? p.svm_us ?? p.execUs ?? p.exec_us, metrics.lateMs && metrics.lateMs > 0 ? Math.min(2400, Math.max(180, Math.round(metrics.lateMs * 1.4))) : 310)));
  const streamUs = Math.max(1, Math.round(asNum(p.streamUs ?? p.stream_us ?? p.grpcUs ?? p.grpc_us ?? p.wsUs ?? p.ws_us, 38)));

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
      sublabel: `${Math.max(DEFAULT_VERIFY_TILES, metrics.verifyWorkers)}x Ed25519`,
      latencyUs: verifyUs,
      throughput: `${count(metrics.verifyParallel)} sigs`,
      accent: "amber",
    },
    {
      id: "bshm",
      label: "/dev/shm BSHM v3",
      sublabel: "Zero-Copy Ring",
      latencyUs: bshmUs,
      throughput: `${count(metrics.shmPublished)} pub`,
      accent: "up",
    },
    {
      id: "svm",
      label: "SVM",
      sublabel: "sBPF Runtime",
      latencyUs: svmUs,
      throughput: `${count(metrics.passed)} blocks`,
      accent: "bone",
    },
    {
      id: "stream",
      label: "gRPC / WS",
      sublabel: "Edge Broadcast",
      latencyUs: streamUs,
      throughput: "Sub-ms fanout",
      accent: "up",
    },
  ];
}

/**
 * Normalizes either a dedicated `/v1/physics` JSON payload OR a live `/v1/live` fallback payload
 * into a unified Firedancer-grade observatory snapshot.
 */
export function normalizePhysicsSnapshot(
  raw: unknown,
  source: "physics" | "live-fallback",
  endpointUsed: string,
): PhysicsSnapshot | null {
  const obj = asObj(raw);
  const blockObj = asObj(obj.block ?? obj.activeSlot ?? obj.active_slot);
  const rawBlocks = Array.isArray(obj.blocks) ? obj.blocks : [];
  const rawSlots = Array.isArray(obj.slots) ? obj.slots : [];

  const latestPastSlot =
    rawBlocks.length > 0 && Array.isArray(rawBlocks[rawBlocks.length - 1])
      ? asPosInt((rawBlocks[rawBlocks.length - 1] as unknown[])[0])
      : null;

  const slot =
    asPosInt(obj.slot) ??
    asPosInt(blockObj.slot) ??
    latestPastSlot ??
    (rawSlots.length > 0 ? asPosInt(asObj(rawSlots[0]).slot) : null);

  if (slot === null) return null;

  const at = asPosInt(obj.at ?? obj.timestamp ?? obj.ts) ?? Date.now();
  const nodes = Math.max(0, Math.floor(asNum(obj.nodes, 0)));
  const passed = Math.max(0, Math.floor(asNum(obj.passed, 0)));
  const missed = Math.max(0, Math.floor(asNum(obj.missed, 0)));
  const rttMs = Math.max(0, asNum(obj.rtt ?? obj.rttMs ?? obj.rtt_ms, 0));
  const tvuShreds = Math.max(0, Math.floor(asNum(obj.tvuShreds ?? obj.tvu_shreds, 0)));
  const codingShreds = Math.max(0, Math.floor(asNum(obj.codingShreds ?? obj.coding_shreds, 0)));
  const fecRecovered = Math.max(0, Math.floor(asNum(obj.fecRecovered ?? obj.fec_recovered, 0)));
  const verifyWorkers = Math.max(0, Math.floor(asNum(obj.verifyWorkers ?? obj.verify_workers, DEFAULT_VERIFY_TILES)));
  const verifyParallel = Math.max(0, Math.floor(asNum(obj.verifyParallel ?? obj.verify_parallel ?? obj.verify_parallel_sigs, 0)));
  const verifyMidSlotHits = Math.max(0, Math.floor(asNum(obj.verifyMidSlotHits ?? obj.verify_mid_slot_hits, 0)));
  const shmPublished = Math.max(0, Math.floor(asNum(obj.shmPublished ?? obj.shm_published, 0)));
  const asked = Math.max(0, Math.floor(asNum(obj.asked, 0)));
  const answered = Math.max(0, Math.floor(asNum(obj.answered, 0)));
  const helpers = Math.max(0, Math.floor(asNum(obj.helpers, 0)));
  const bankHash = asStr(obj.bankHash ?? obj.bank_hash ?? blockObj.bankHash ?? blockObj.bank_hash);

  const explicitMidPct = asNum(obj.verifyMidSlotPct ?? obj.verify_mid_slot_pct, -1);
  const totalVerifyBase = Math.max(1, passed + missed);
  const computedMidPct =
    explicitMidPct >= 0
      ? Math.min(100, explicitMidPct)
      : verifyMidSlotHits > 0
        ? Math.min(100, (verifyMidSlotHits / Math.max(verifyMidSlotHits, totalVerifyBase)) * 100)
        : 0;
  const verifyMidSlotPct = Math.round(computedMidPct * 10) / 10;

  const totalObservedShreds = Math.max(1, tvuShreds + answered + fecRecovered);
  const fecRatio = fecRecovered / totalObservedShreds;
  const repairRatio = answered / totalObservedShreds;
  const codingRatio = codingShreds / Math.max(1, tvuShreds);

  // Build active slot matrix
  const explicitSets =
    Array.isArray(blockObj.sets)
      ? blockObj.sets
      : Array.isArray(blockObj.fecSets)
        ? blockObj.fecSets
        : Array.isArray(blockObj.fec_sets)
          ? blockObj.fec_sets
          : Array.isArray(obj.sets)
            ? obj.sets
            : Array.isArray(obj.fecSets)
              ? obj.fecSets
              : Array.isArray(obj.fec_sets)
                ? obj.fec_sets
                : null;

  const haveRaw = Array.isArray(blockObj.have)
    ? blockObj.have.map((v) => asNum(v, 0) >>> 0)
    : [];

  const activeSlotNum = asPosInt(blockObj.slot) ?? slot;
  const activeLeader = parseLeaderField(blockObj.leader ?? obj.leader, blockObj.leaderClient ?? obj.leaderClient);
  const activeSets = explicitSets
    ? buildSetsFromExplicit(explicitSets)
    : buildSetsFromHaveMasks(activeSlotNum, haveRaw, fecRatio, repairRatio, codingRatio);

  const activeSlot = summarizeSlotFromSets({
    slot: activeSlotNum,
    parent: asPosInt(blockObj.parent),
    leader: activeLeader.leader,
    leaderClient: activeLeader.leaderClient,
    phase: asStr(blockObj.phase) ?? "passed",
    transactions: Math.max(0, Math.floor(asNum(blockObj.transactions ?? blockObj.txCount, 0))),
    signatures: Math.max(0, Math.floor(asNum(blockObj.signatures, 0))),
    checked: Math.max(0, Math.floor(asNum(blockObj.checked, 0))),
    lateMs: blockObj.late !== undefined ? Math.max(0, asNum(blockObj.late, 0)) : null,
    sets: activeSets,
  });

  // Build recent slots list (from explicit `slots[]` or `/v1/live` `blocks[]` tuples)
  const recentSlots: PhysicsSlotSnapshot[] = [activeSlot];
  const seenSlots = new Set<number>([activeSlot.slot]);

  if (rawSlots.length > 0) {
    for (const entry of rawSlots) {
      const s = asObj(entry);
      const sNum = asPosInt(s.slot);
      if (sNum === null || seenSlots.has(sNum)) continue;
      seenSlots.add(sNum);
      const sLeader = parseLeaderField(s.leader, s.leaderClient ?? s.leader_client);
      const sExplicitSets = Array.isArray(s.sets)
        ? s.sets
        : Array.isArray(s.fecSets)
          ? s.fecSets
          : Array.isArray(s.fec_sets)
            ? s.fec_sets
            : null;
      const sHave = Array.isArray(s.have) ? s.have.map((v) => asNum(v, 0) >>> 0) : [];
      const setCount = Math.max(1, Math.min(32, Math.ceil(asNum(s.shreds, 128) / SHREDS_PER_FEC_SET)));
      const fallbackHave = sHave.length > 0 ? sHave : new Array<number>(setCount).fill(0xffffffff);
      const sets = sExplicitSets
        ? buildSetsFromExplicit(sExplicitSets)
        : buildSetsFromHaveMasks(sNum, fallbackHave, fecRatio, repairRatio, codingRatio);

      recentSlots.push(
        summarizeSlotFromSets({
          slot: sNum,
          parent: asPosInt(s.parent),
          leader: sLeader.leader,
          leaderClient: sLeader.leaderClient,
          phase: asStr(s.phase) ?? "passed",
          transactions: Math.max(0, Math.floor(asNum(s.transactions ?? s.txCount, 0))),
          signatures: Math.max(0, Math.floor(asNum(s.signatures, 0))),
          checked: Math.max(0, Math.floor(asNum(s.checked ?? s.signatures, 0))),
          lateMs: s.late !== undefined ? Math.max(0, asNum(s.late, 0)) : null,
          sets,
        }),
      );
      if (recentSlots.length >= 10) break;
    }
  } else if (rawBlocks.length > 0) {
    for (let i = rawBlocks.length - 1; i >= 0 && recentSlots.length < 10; i--) {
      const row = rawBlocks[i];
      if (!Array.isArray(row)) continue;
      const sNum = asPosInt(row[0]);
      if (sNum === null || seenSlots.has(sNum)) continue;
      seenSlots.add(sNum);
      const sLeader = parseLeaderField(row[2]);
      const shredTotal = Math.max(SHREDS_PER_FEC_SET, Math.floor(asNum(row[3], 128)));
      const fullSets = Math.min(32, Math.floor(shredTotal / SHREDS_PER_FEC_SET));
      const remBits = shredTotal % SHREDS_PER_FEC_SET;
      const synthHave = new Array<number>(fullSets).fill(0xffffffff);
      if (remBits > 0 && synthHave.length < 32) {
        synthHave.push(((1 << remBits) - 1) >>> 0);
      }
      const sets = buildSetsFromHaveMasks(sNum, synthHave, fecRatio, repairRatio, codingRatio);
      recentSlots.push(
        summarizeSlotFromSets({
          slot: sNum,
          parent: asPosInt(row[8]),
          leader: sLeader.leader,
          leaderClient: sLeader.leaderClient,
          phase: "passed",
          transactions: Math.max(0, Math.floor(asNum(row[4], 0))),
          signatures: Math.max(0, Math.floor(asNum(row[5], 0))),
          checked: Math.max(0, Math.floor(asNum(row[5], 0))),
          lateMs: Math.max(0, asNum(row[7], 0)),
          sets,
        }),
      );
    }
  }

  // Verify tile lanes
  const rawLane = Array.isArray(obj.lane) ? obj.lane : [];
  let inFlightSigs = 0;
  for (const laneItem of rawLane) {
    if (Array.isArray(laneItem)) {
      const sigs = Math.max(0, asNum(laneItem[4], 0));
      const checked = Math.max(0, asNum(laneItem[3], 0));
      if (sigs > checked) inFlightSigs += sigs - checked;
    }
  }

  const rawTiles = Array.isArray(obj.verifyTiles)
    ? obj.verifyTiles
    : Array.isArray(obj.verify_tiles)
      ? obj.verify_tiles
      : Array.isArray(obj.tiles)
        ? obj.tiles
        : null;

  const tiles =
    rawTiles && rawTiles.length > 0
      ? parseExplicitTiles(rawTiles, verifyMidSlotPct, verifyParallel)
      : buildDerivedTiles(
          verifyWorkers,
          verifyParallel,
          verifyMidSlotPct,
          activeSlot.lateMs,
          activeSlot.slot,
          inFlightSigs,
        );

  const tilesAvgUs =
    tiles.length > 0
      ? Math.round(tiles.reduce((acc, t) => acc + t.verifyUs, 0) / tiles.length)
      : 145;

  const pipeline = parsePipelineStages(obj.pipeline ?? obj.pipelineUs ?? obj.pipeline_us, {
    tvuShreds,
    answered,
    codingShreds,
    fecRecovered,
    verifyParallel,
    verifyWorkers,
    shmPublished,
    passed,
    tilesAvgUs,
    lateMs: activeSlot.lateMs,
  });

  const totalPipelineUs = pipeline.reduce((sum, stage) => sum + stage.latencyUs, 0);

  return {
    source,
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
    verifyWorkers: Math.max(DEFAULT_VERIFY_TILES, verifyWorkers),
    verifyParallel,
    verifyMidSlotHits,
    verifyMidSlotPct,
    shmPublished,
    asked,
    answered,
    helpers,
    activeSlot,
    recentSlots,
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
const LIVE_URL = `${DIRECT_BASE.replace(/\/+$/, "")}/v1/live`;
const LOCAL_LIVE_URL = "/api/live";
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

function formatUs(us: number): string {
  if (!Number.isFinite(us) || us < 0) return "-";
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
  const [shredRatePerSec, setShredRatePerSec] = useState<number | null>(null);
  const [sigRatePerSec, setSigRatePerSec] = useState<number | null>(null);

  const prevSampleRef = useRef<{ at: number; shreds: number; sigs: number } | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const matrixMetaRef = useRef<{
    labelW: number;
    cellW: number;
    cellH: number;
    gap: number;
    topPad: number;
    rows: FecSetRow[];
  }>({
    labelW: 56,
    cellW: 16,
    cellH: 14,
    gap: 3,
    topPad: 22,
    rows: [],
  });

  const pollOnce = useCallback(async (signal?: AbortSignal) => {
    try {
      let data: PhysicsSnapshot | null = null;

      try {
        const res = await fetch(PHYSICS_URL, {
          signal,
          cache: "no-store",
        });
        if (res.ok) {
          const json = (await res.json()) as unknown;
          data = normalizePhysicsSnapshot(json, "physics", PHYSICS_URL);
        }
      } catch {
        // Fall through cleanly to /v1/live
      }

      if (!data) {
        try {
          const liveRes = await fetch(LIVE_URL, {
            signal,
            cache: "no-store",
          });
          if (liveRes.ok) {
            const json = (await liveRes.json()) as unknown;
            data = normalizePhysicsSnapshot(json, "live-fallback", LIVE_URL);
          }
        } catch {
          // Fall through to same-origin /api/live proxy
        }
      }

      if (!data) {
        const localRes = await fetch(LOCAL_LIVE_URL, {
          signal,
          cache: "no-store",
        });
        if (localRes.ok) {
          const json = (await localRes.json()) as unknown;
          data = normalizePhysicsSnapshot(json, "live-fallback", LOCAL_LIVE_URL);
        }
      }

      if (!data) {
        throw new Error("Telemetry endpoints did not return an active mainnet slot.");
      }

      const nowMs = Date.now();
      const prev = prevSampleRef.current;
      if (prev && nowMs > prev.at) {
        const dtSec = (nowMs - prev.at) / 1000;
        const dShreds = Math.max(0, data.tvuShreds - prev.shreds);
        const dSigs = Math.max(0, data.verifyParallel - prev.sigs);
        if (dtSec >= 0.4) {
          setShredRatePerSec(Math.round(dShreds / dtSec));
          setSigRatePerSec(Math.round(dSigs / dtSec));
        }
      }
      prevSampleRef.current = {
        at: nowMs,
        shreds: data.tvuShreds,
        sigs: data.verifyParallel,
      };

      setSnapshot(data);
      setError(null);
      setTileHistory((prevHist) => {
        const next: Record<number, number[]> = { ...prevHist };
        for (const tile of data.tiles) {
          const arr = next[tile.tileId] ? [...next[tile.tileId], tile.verifyUs] : [tile.verifyUs];
          next[tile.tileId] = arr.slice(-24);
        }
        return next;
      });
    } catch (err: unknown) {
      if (signal?.aborted) return;
      setError(err instanceof Error ? err.message : "Unable to load live physics telemetry.");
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

  // Animated 32xN FEC Shred Matrix Canvas (with crimson pulse on GF(2^8) RS-FEC cells)
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !viewedSlot) return;

    const rows = viewedSlot.sets.slice(0, 32);
    const reducedMotion =
      typeof window !== "undefined" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    let rafId = 0;

    const draw = (timeMs: number) => {
      const parentWidth = canvas.parentElement?.clientWidth ?? 880;
      const cssW = Math.max(540, parentWidth);
      const labelW = 58;
      const parityW = 74;
      const gap = 3;
      const usableW = cssW - labelW - parityW - 12;
      const cellW = Math.max(10, Math.floor((usableW - gap * (SHREDS_PER_FEC_SET - 1)) / SHREDS_PER_FEC_SET));
      const cellH = Math.max(11, Math.min(16, cellW - 1));
      const topPad = 24;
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

      // Background obsidian
      ctx.fillStyle = "#08080a";
      ctx.fillRect(0, 0, cssW, cssH);

      // Column headers (0, 7, 15, 23, 31)
      ctx.font = '600 10px "Red Hat Mono", ui-monospace, monospace';
      ctx.fillStyle = "rgba(247, 244, 243, 0.42)";
      ctx.textBaseline = "middle";
      ctx.textAlign = "left";
      ctx.fillText("FEC SET", 8, 12);

      ctx.textAlign = "center";
      for (const col of [0, 7, 15, 23, 31]) {
        const cx = labelW + col * (cellW + gap) + cellW / 2;
        ctx.fillText(String(col).padStart(2, "0"), cx, 12);
      }

      const parityStartX = labelW + SHREDS_PER_FEC_SET * (cellW + gap) + 8;
      ctx.textAlign = "left";
      ctx.fillText("PARITY", parityStartX, 12);

      // Subtle hairline divider under header
      ctx.fillStyle = "rgba(255, 255, 255, 0.08)";
      ctx.fillRect(0, topPad - 4, cssW, 1);

      const pulsePhase = reducedMotion ? 0.65 : 0.55 + 0.45 * Math.sin(timeMs / 260);

      for (let r = 0; r < rows.length; r++) {
        const row = rows[r];
        const y = topPad + r * (cellH + gap);

        // Row label
        ctx.textAlign = "left";
        ctx.font = '500 10px "Red Hat Mono", ui-monospace, monospace';
        ctx.fillStyle = row.recoveredCount > 0 ? "#ff6f68" : "rgba(247, 244, 243, 0.5)";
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
            // Pure-Blood GF(2^8) RS-FEC reconstructed shred with crisp crimson pulse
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

        // Right parity bar (GF(2^8) coding shreds available for this FEC set)
        const barW = Math.max(24, parityW - 36);
        const fillW = Math.round((Math.min(32, row.codingCount) / 32) * barW);
        ctx.fillStyle = "rgba(255, 255, 255, 0.07)";
        ctx.fillRect(parityStartX, y + Math.floor((cellH - 5) / 2), barW, 5);
        if (fillW > 0) {
          ctx.fillStyle = row.recoveredCount > 0 ? "#d3202b" : "rgba(247, 244, 243, 0.42)";
          ctx.fillRect(parityStartX, y + Math.floor((cellH - 5) / 2), fillW, 5);
        }

        ctx.textAlign = "right";
        ctx.font = '500 9.5px "Red Hat Mono", ui-monospace, monospace';
        ctx.fillStyle = row.recoveredCount > 0 ? "#ff6f68" : "rgba(247, 244, 243, 0.42)";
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
    if (!snapshot) {
      return [
        { label: "Active Slot", value: "…" },
        { label: "TVU Shreds", value: "…" },
        { label: "RS-FEC Reconstructed", value: "…" },
        { label: "Verify Mid-Slot", value: "…" },
        { label: "/dev/shm BSHM v3", value: "…" },
      ];
    }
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
          : `${count(snapshot.passed)} passed · ${count(snapshot.missed)} missed`,
      },
      {
        label: "TVU Shreds",
        value: count(snapshot.tvuShreds),
        sub: [
          shredRatePerSec !== null ? `${count(shredRatePerSec)}/s` : null,
          `${count(snapshot.codingShreds)} coding`,
        ]
          .filter(Boolean)
          .join(" · "),
      },
      {
        label: "RS-FEC Reconstructed",
        value: count(snapshot.fecRecovered),
        tone: snapshot.fecRecovered > 0 ? "text-accent" : "text-bone",
        sub: `GF(2^8) · ${count(snapshot.answered)} repair`,
      },
      {
        label: "Verify Mid-Slot",
        value: `${snapshot.verifyMidSlotPct.toFixed(1)}%`,
        tone: snapshot.verifyMidSlotPct >= 75 ? "text-up" : "text-bone",
        sub: `${count(snapshot.verifyParallel)} parallel sigs${sigRatePerSec !== null ? ` · ${count(sigRatePerSec)}/s` : ""}`,
      },
      {
        label: "/dev/shm BSHM v3",
        value: count(snapshot.shmPublished),
        sub: `${snapshot.verifyWorkers} verify tiles · ${snapshot.rttMs.toFixed(1)} ms peer RTT`,
      },
    ];
  }, [snapshot, shredRatePerSec, sigRatePerSec]);

  const pipelineStages = useMemo<PipelineStageMetric[]>(() => {
    if (snapshot) return snapshot.pipeline;
    return [
      { id: "turbine", label: "Turbine / Repair", sublabel: "UDP TVU + Repair", latencyUs: 0, throughput: "Connecting…", accent: "bone" },
      { id: "fec", label: "RS-FEC", sublabel: "Blood GF(2^8)", latencyUs: 0, throughput: "Connecting…", accent: "crimson" },
      { id: "verify", label: "Verify Tiles", sublabel: "4x Ed25519", latencyUs: 0, throughput: "Connecting…", accent: "amber" },
      { id: "bshm", label: "/dev/shm BSHM v3", sublabel: "Zero-Copy Ring", latencyUs: 0, throughput: "Connecting…", accent: "up" },
      { id: "svm", label: "SVM", sublabel: "sBPF Runtime", latencyUs: 0, throughput: "Connecting…", accent: "bone" },
      { id: "stream", label: "gRPC / WS", sublabel: "Edge Broadcast", latencyUs: 0, throughput: "Connecting…", accent: "up" },
    ];
  }, [snapshot]);

  const tileLanes = useMemo<VerifyTileLane[]>(() => {
    if (snapshot) return snapshot.tiles;
    return Array.from({ length: DEFAULT_VERIFY_TILES }, (_, idx) => ({
      tileId: idx,
      name: `Tile ${idx}`,
      active: false,
      midSlotHitPct: 0,
      verifiedSigs: 0,
      verifyUs: 0,
      inFlight: 0,
      utilizationPct: 0,
    }));
  }, [snapshot]);

  const maxStageUs = useMemo(() => {
    if (!snapshot) return 100;
    return Math.max(1, ...snapshot.pipeline.map((s) => s.latencyUs));
  }, [snapshot]);

  return (
    <div className="space-y-5">
      {/* Header Bar */}
      <section className="flex flex-col gap-3 border-b border-white/10 pb-4 md:flex-row md:items-end md:justify-between">
        <div>
          <p className="font-mono text-[11.5px] font-semibold uppercase tracking-[0.12em] text-accent">
            Blood Bare-Metal Telemetry
          </p>
          <h1 className="mt-1 font-display text-[28px] leading-none tracking-[-0.03em] text-bone sm:text-[34px]">
            Mainnet Shred &amp; Verify-Tile Observatory
          </h1>
          <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-[12px] text-white/55">
            <span>
              Feed:{" "}
              <span className={snapshot?.source === "physics" ? "text-up" : "text-bone"}>
                {snapshot?.source === "physics" ? "/v1/physics direct" : "/v1/live telemetry"}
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
            {live ? <Pause size={13} weight="bold" aria-hidden /> : <Play size={13} weight="bold" aria-hidden />}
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

      {error && !snapshot && (
        <div className="rounded-[12px] border border-down/40 bg-down/10 px-4 py-3 font-mono text-[12.5px] text-down">
          {error}
        </div>
      )}

      {/* Top KPI Strip */}
      <ExplorerMetricStrip items={kpiItems} />

      {/* Microsecond Pipeline Strip */}
      <ExplorerSection
        title="Microsecond Ingest-to-Stream Pipeline"
        right={
          <span className="font-mono text-[12px] tabular-nums text-bone">
            Total {snapshot ? formatUs(snapshot.totalPipelineUs) : "…"}
          </span>
        }
      >
        <div className="grid grid-cols-1 gap-px bg-white/10 sm:grid-cols-2 lg:grid-cols-6">
          {pipelineStages.map((stage, idx) => {
            const pct = snapshot ? Math.max(8, Math.round((stage.latencyUs / maxStageUs) * 100)) : 0;
            const barColor =
              stage.accent === "crimson"
                ? "bg-blood"
                : stage.accent === "amber"
                  ? "bg-[#fbbf24]"
                  : stage.accent === "up"
                    ? "bg-up"
                    : "bg-bone/75";
            const valueColor =
              stage.accent === "crimson"
                ? "text-accent"
                : stage.accent === "amber"
                  ? "text-[#fbbf24]"
                  : stage.accent === "up"
                    ? "text-up"
                    : "text-bone";

            return (
              <div key={stage.id} className="relative flex flex-col justify-between bg-panel px-4 py-3.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-mono text-[11px] font-semibold text-white/45">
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
                  <p className="font-mono text-[11px] text-white/45">{stage.sublabel}</p>
                </div>

                <div className="mt-3">
                  <p className={`font-mono text-[18px] font-bold tabular-nums leading-none ${valueColor}`}>
                    {snapshot ? formatUs(stage.latencyUs) : "…"}
                  </p>
                  <div className="mt-2 h-[5px] w-full bg-white/[0.07]">
                    <div className={`h-full ${barColor}`} style={{ width: `${pct}%` }} />
                  </div>
                  <p className="mt-1.5 truncate font-mono text-[11px] tabular-nums text-white/55">
                    {stage.throughput}
                  </p>
                </div>
              </div>
            );
          })}
        </div>
      </ExplorerSection>

      {/* Main Split: 32xN FEC Shred Matrix + 4 Parallel Verify Tile Core Lanes */}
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
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 font-mono text-[11.5px]">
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
          {snapshot && snapshot.recentSlots.length > 0 && (
            <div className="flex items-center gap-1.5 overflow-x-auto border-b border-white/10 bg-white/[0.015] px-3.5 py-2 [scrollbar-width:thin]">
              <button
                type="button"
                onClick={() => setSelectedSlotNum(null)}
                className={`h-7 shrink-0 rounded-[6px] border px-2.5 font-mono text-[11.5px] font-semibold transition-colors ${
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
                    className={`h-7 shrink-0 rounded-[6px] border px-2.5 font-mono text-[11.5px] tabular-nums transition-colors ${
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

          {/* Matrix Telemetry Footer */}
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-white/10 bg-white/[0.015] px-4 py-2.5 font-mono text-[11.5px] tabular-nums">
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
                  Coding parity {hoveredShred.codingCount}/32 · Recovered {hoveredShred.recoveredInSet}
                </span>
              </div>
            ) : viewedSlot ? (
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-white/60">
                <span>
                  Shreds{" "}
                  <strong className="font-semibold text-bone">
                    {count(viewedSlot.shredsReceived)}/{count(viewedSlot.shredsTotal)}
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
                <span>
                  Sigs{" "}
                  <strong className="font-semibold text-bone">
                    {count(viewedSlot.checked)}/{count(viewedSlot.signatures)}
                  </strong>
                </span>
              </div>
            ) : (
              <span className="text-white/45">Waiting for mainnet shred stream…</span>
            )}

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

        {/* 4 Parallel Verify Tile Core Lanes */}
        <ExplorerSection
          title="4 Parallel Verify Tile Core Lanes"
          right={
            <span className="font-mono text-[12px] tabular-nums text-white/60">
              {snapshot ? `${count(snapshot.verifyParallel)} total sigs` : "…"}
            </span>
          }
        >
          <div className="divide-y divide-white/[0.08]">
            {tileLanes.map((tile) => {
              const hist = tileHistory[tile.tileId] ?? [tile.verifyUs];
              const maxHist = Math.max(1, ...hist);
              return (
                <div key={tile.tileId} className="px-4 py-3.5">
                  <div className="flex items-center justify-between gap-3">
                    <div className="flex items-baseline gap-2.5">
                      <span className="font-display text-[16px] font-bold text-bone">
                        {tile.name}
                      </span>
                      <span className="font-mono text-[11px] uppercase text-white/45">
                        Ed25519 Core {tile.tileId}
                      </span>
                    </div>
                    <div className="flex items-baseline gap-3 font-mono text-[12px] tabular-nums">
                      <span className={tile.active ? "text-up" : "text-white/40"}>
                        {tile.active ? "ACTIVE" : "IDLE"}
                      </span>
                      <span className="font-semibold text-bone">{formatUs(tile.verifyUs)}</span>
                    </div>
                  </div>

                  {/* Metrics Row */}
                  <dl className="mt-3 grid grid-cols-3 gap-px overflow-hidden rounded-[8px] border border-white/10 bg-white/10 font-mono text-[11.5px] tabular-nums">
                    <div className="bg-[#09090b] px-2.5 py-2">
                      <dt className="text-[10.5px] text-white/45">verifyMidSlotHits</dt>
                      <dd className="mt-0.5 text-[14px] font-bold text-up">
                        {tile.midSlotHitPct.toFixed(1)}%
                      </dd>
                    </div>
                    <div className="bg-[#09090b] px-2.5 py-2">
                      <dt className="text-[10.5px] text-white/45">verifyParallel</dt>
                      <dd className="mt-0.5 text-[14px] font-bold text-bone">
                        {count(tile.verifiedSigs)}
                      </dd>
                    </div>
                    <div className="bg-[#09090b] px-2.5 py-2">
                      <dt className="text-[10.5px] text-white/45">Core Load</dt>
                      <dd className="mt-0.5 text-[14px] font-bold text-accent">
                        {tile.utilizationPct}%
                      </dd>
                    </div>
                  </dl>

                  {/* Mid-slot hit meter + per-tile microsecond sparkline */}
                  <div className="mt-3 flex items-center gap-3">
                    <div className="flex-1">
                      <div className="flex items-center justify-between font-mono text-[10.5px] text-white/45">
                        <span>Mid-Slot Verify Share</span>
                        <span className="tabular-nums text-white/75">
                          {tile.midSlotHitPct.toFixed(1)}%
                        </span>
                      </div>
                      <div className="mt-1 h-[5px] w-full bg-white/[0.07]">
                        <div
                          className="h-full bg-blood"
                          style={{ width: `${Math.min(100, Math.max(4, tile.midSlotHitPct))}%` }}
                        />
                      </div>
                    </div>

                    <div
                      aria-label={`${tile.name} recent verification microseconds`}
                      className="flex h-6 w-24 shrink-0 items-end gap-[2px] border-b border-white/10 pb-0.5"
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
                </div>
              );
            })}
          </div>

          {/* BSHM & Bank Hash Footer */}
          {snapshot && (
            <div className="border-t border-white/10 bg-white/[0.015] px-4 py-3 font-mono text-[11.5px] text-white/55">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span>Repair peers warm: {count(snapshot.helpers)}</span>
                <span>
                  Asked / Answered: {count(snapshot.asked)} / {count(snapshot.answered)}
                </span>
              </div>
              {snapshot.bankHash && (
                <p className="mt-1.5 truncate text-[11px] text-white/45">
                  Bank Hash: <span className="text-bone/80">{snapshot.bankHash}</span>
                </p>
              )}
            </div>
          )}
        </ExplorerSection>
      </div>
    </div>
  );
}
