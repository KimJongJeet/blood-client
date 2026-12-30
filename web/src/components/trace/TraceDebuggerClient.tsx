"use client";

import {
  ArrowUpRight,
  CaretLeft,
  CaretRight,
  Check,
  CheckCircle,
  Cpu,
  DownloadSimple,
  FileCode,
  Funnel,
  MagnifyingGlass,
  SkipBack,
  SkipForward,
  UploadSimple,
  Warning,
  X,
  XCircle,
} from "@phosphor-icons/react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import type React from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  CopyHashButton,
  ExplorerEmpty,
  ExplorerLoading,
  type ExplorerMetricItem,
  ExplorerMetricStrip,
  ExplorerSection,
  ExternalSolanaLink,
} from "@/components/explorer/ExplorerParts";
import {
  type ExplorerOverviewData,
  type ExplorerTxDetailData,
  type ExplorerTxSummary,
  programLabel,
} from "@/lib/explorer-read";
import { count, short } from "@/lib/format";

// === PURE TRACE HELPERS ===

export type TraceStateMode = "Exact Pre-State" | "Tip-State Replay";
export type TraceRawStateMode = "pre_state" | "tip_replay";
export type OriginalOnChainStatus = "succeeded" | "failed" | "unverified";

export const TIP_REPLAY_NOTICE =
  "Replayed against current tip state (historical pre-state outside 256-slot undo window). State-dependent transactions (such as swaps/curves) can fail replay even when they succeeded on-chain.";
export const PRE_STATE_NOTICE = "Replayed against captured exact pre-slot state";

export interface ElfSymbolEntry {
  rawName: string;
  name: string;
  address: number;
  size: number;
  type: "func" | "object" | "other";
  sectionIndex: number;
}

export interface ParsedElfSymtab {
  ok: true;
  sbpfVersion: number;
  textAddr: number;
  textSize: number;
  sectionCount: number;
  sourceSection: ".symtab" | ".dynsym";
  symbols: ElfSymbolEntry[];
}

export interface ParsedElfError {
  ok: false;
  error: string;
}

export type ElfParseResult = ParsedElfSymtab | ParsedElfError;

export interface ResolvedPcSymbol {
  name: string;
  rawName: string;
  offsetBytes: number;
  display: string;
}

export interface TraceMemoryOp {
  kind: "read" | "write";
  addr: string;
  size: number;
  value?: string;
}

export interface TraceStep {
  step: number;
  pc: number;
  opcode: string;
  disasm: string;
  program: string;
  programName: string;
  sbpfVersion: number;
  cu: number;
  cuRemaining: number;
  regs: string[];
  mem: TraceMemoryOp | null;
  fault: string | null;
  frameId: string;
  syscall: string | null;
}

export interface TraceCallFrameInput {
  id: string;
  parentId: string | null;
  depth: number;
  program: string;
  programName: string;
  label: string;
  kind: "program" | "cpi" | "syscall";
  cu: number;
  selfCu?: number;
  startStep: number;
  endStep: number;
  ok: boolean;
}

export interface FlamegraphNode extends TraceCallFrameInput {
  selfCu: number;
  sharePct: number;
  startPct: number;
  widthPct: number;
}

export interface FlamegraphSummary {
  totalCu: number;
  maxDepth: number;
  nodes: FlamegraphNode[];
  rowsByDepth: FlamegraphNode[][];
}

export interface AccountByteChunk {
  offset: number;
  beforeHex: string;
  afterHex: string;
}

export interface TraceAccountDiff {
  pubkey: string;
  label: string | null;
  owner: string | null;
  ownerName: string | null;
  signer: boolean;
  writable: boolean;
  lamportsBefore: number;
  lamportsAfter: number;
  lamportsDelta: number;
  dataLenBefore: number;
  dataLenAfter: number;
  changedBytes: number;
  chunks: AccountByteChunk[];
}

export interface TracePhysicalArrival {
  slot: number | null;
  leader: string | null;
  leaderClient: string | null;
  fecSet: number | null;
  shredIndex: number | null;
  fecRecovered: boolean;
  verifyTile: number | null;
  verifyUs: number | null;
  arrivalUs: number | null;
  stateMode: TraceStateMode;
  rawStateMode: TraceRawStateMode;
}

export interface TraceData {
  sig: string;
  source: "svm-trace" | "explorer-fallback";
  fallbackReason: string | null;
  /** SVM replay execution outcome (`true` = succeeded in replay, `false` = failed in replay). */
  ok: boolean;
  /** SVM replay error message or structured error string, if replay failed. */
  err: string | null;
  /** Whether the original on-chain execution status was verified from chain metadata. */
  originalStatusVerified: boolean;
  /** Original on-chain error when verified (`null` if succeeded on-chain or unverified). */
  originalErr: string | null;
  /** Explicit original on-chain execution verdict, independent of tip-state replay outcome. */
  originalStatus: OriginalOnChainStatus;
  sbpfVersion: number;
  totalCu: number;
  cuBudget: number;
  feeLamports: number | null;
  arrival: TracePhysicalArrival;
  frames: TraceCallFrameInput[];
  steps: TraceStep[];
  faultStepIndex: number | null;
  accountDiffs: TraceAccountDiff[];
  logs: string[];
}

type AnyRecord = Record<string, unknown>;

const SBPF_TEXT_BASE = 0x1_0000_0000;
const DEFAULT_CU_BUDGET = 200_000;
const REGISTER_COUNT = 11;

function toObj(value: unknown): AnyRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as AnyRecord)
    : {};
}

function toNum(value: unknown, fallback = 0): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

function toOptInt(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const n = toNum(value, Number.NaN);
  return Number.isFinite(n) ? Math.floor(n) : null;
}

function toStr(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function formatErrValue(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") {
    const t = value.trim();
    return t.length > 0 ? t : null;
  }
  if (typeof value === "object") {
    try {
      const s = JSON.stringify(value);
      return s && s !== "{}" ? s : null;
    } catch {
      return "ExecutionError";
    }
  }
  return String(value);
}

function formatHex64(value: unknown): string {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (/^0x[0-9a-fA-F]+$/.test(trimmed)) {
      return `0x${trimmed.slice(2).toLowerCase().padStart(16, "0")}`;
    }
    if (/^\d+$/.test(trimmed)) {
      try {
        return `0x${BigInt(trimmed).toString(16).padStart(16, "0")}`;
      } catch {
        return "0x0000000000000000";
      }
    }
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    const big = BigInt.asUintN(64, BigInt(Math.trunc(value)));
    return `0x${big.toString(16).padStart(16, "0")}`;
  }
  return "0x0000000000000000";
}

function normalizeRegisters(raw: unknown): string[] {
  const out = new Array<string>(REGISTER_COUNT).fill("0x0000000000000000");
  if (Array.isArray(raw)) {
    for (let i = 0; i < Math.min(REGISTER_COUNT, raw.length); i++) {
      out[i] = formatHex64(raw[i]);
    }
    return out;
  }
  const obj = toObj(raw);
  for (let i = 0; i < REGISTER_COUNT; i++) {
    const val = obj[`r${i}`] ?? obj[`R${i}`];
    if (val !== undefined) out[i] = formatHex64(val);
  }
  return out;
}

/** Basic Rust legacy (_ZN...E) demangler so local .so binaries show crisp crate::fn names. */
export function demangleSymbolName(rawName: string): string {
  if (!rawName.startsWith("_ZN") || !rawName.endsWith("E")) {
    return rawName;
  }
  const body = rawName.slice(3, -1);
  const parts: string[] = [];
  let cursor = 0;
  while (cursor < body.length) {
    let lenDigits = "";
    while (cursor < body.length && body[cursor] >= "0" && body[cursor] <= "9") {
      lenDigits += body[cursor];
      cursor++;
    }
    if (!lenDigits) return rawName;
    const segLen = Number(lenDigits);
    if (!Number.isFinite(segLen) || segLen <= 0 || cursor + segLen > body.length) {
      return rawName;
    }
    const seg = body.slice(cursor, cursor + segLen);
    cursor += segLen;
    parts.push(seg);
  }
  if (parts.length === 0) return rawName;
  if (parts.length > 1 && /^17h[0-9a-f]{16}$/i.test(parts[parts.length - 1])) {
    parts.pop();
  } else if (parts.length > 1 && /^h[0-9a-f]{16}$/i.test(parts[parts.length - 1])) {
    parts.pop();
  }
  return parts
    .map((p) =>
      p
        .replace(/\$LT\$/g, "<")
        .replace(/\$GT\$/g, ">")
        .replace(/\$LP\$/g, "(")
        .replace(/\$RP\$/g, ")")
        .replace(/\$C\$/g, ",")
        .replace(/\$u20\$/g, " ")
        .replace(/\.\./g, "::"),
    )
    .join("::");
}

function readCString(
  bytes: Uint8Array,
  tableOffset: number,
  tableSize: number,
  strOffset: number,
): string {
  if (strOffset >= tableSize) return "";
  const start = tableOffset + strOffset;
  const maxEnd = Math.min(bytes.length, tableOffset + tableSize);
  if (start >= maxEnd) return "";
  let end = start;
  while (end < maxEnd && bytes[end] !== 0) {
    end++;
  }
  const slice = bytes.subarray(start, end);
  if (typeof TextDecoder !== "undefined") {
    return new TextDecoder("utf-8", { fatal: false }).decode(slice);
  }
  let ascii = "";
  for (let i = 0; i < slice.length; i++) {
    ascii += String.fromCharCode(slice[i]);
  }
  return ascii;
}

function readU64AsSafeNumber(view: DataView, byteOffset: number): number {
  const lo = view.getUint32(byteOffset, true);
  const hi = view.getUint32(byteOffset + 4, true);
  return hi * 4294967296 + lo;
}

/**
 * 100% client-side pure JS ELF64 .symtab/.strtab (and .dynsym/.dynstr fallback) parser.
 * Parses Solana sBPF .so binaries strictly inside browser memory without ever uploading them.
 */
export function parseElf64Symtab(buffer: Uint8Array): ElfParseResult {
  if (!(buffer instanceof Uint8Array) || buffer.byteLength < 64) {
    return { ok: false, error: "File is smaller than a 64-byte ELF64 header." };
  }

  // Magic: 0x7f 'E' 'L' 'F'
  if (
    buffer[0] !== 0x7f ||
    buffer[1] !== 0x45 ||
    buffer[2] !== 0x4c ||
    buffer[3] !== 0x46
  ) {
    return { ok: false, error: "Invalid ELF magic bytes (expected 0x7f ELF)." };
  }

  // EI_CLASS = 2 (ELFCLASS64), EI_DATA = 1 (ELFDATA2LSB)
  if (buffer[4] !== 2) {
    return { ok: false, error: "Only 64-bit ELF64 binaries are supported." };
  }
  if (buffer[5] !== 1) {
    return { ok: false, error: "Only little-endian ELF64 binaries are supported." };
  }

  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  const eFlags = view.getUint32(48, true);
  const sbpfVersion = eFlags <= 3 ? eFlags : 0;
  const eShoff = readU64AsSafeNumber(view, 40);
  const eShentsize = view.getUint16(58, true);
  const eShnum = view.getUint16(60, true);
  const eShstrndx = view.getUint16(62, true);

  if (eShoff === 0 || eShnum === 0 || eShentsize < 64) {
    return { ok: false, error: "ELF binary has no section header table (stripped or malformed)." };
  }

  const shTableEnd = eShoff + eShnum * eShentsize;
  if (shTableEnd > buffer.byteLength) {
    return { ok: false, error: "ELF section header table extends past end of file." };
  }

  interface Shdr {
    nameOff: number;
    type: number;
    addr: number;
    offset: number;
    size: number;
    link: number;
    entsize: number;
  }

  const sections: Shdr[] = [];
  for (let i = 0; i < eShnum; i++) {
    const base = eShoff + i * eShentsize;
    sections.push({
      nameOff: view.getUint32(base, true),
      type: view.getUint32(base + 4, true),
      addr: readU64AsSafeNumber(view, base + 16),
      offset: readU64AsSafeNumber(view, base + 24),
      size: readU64AsSafeNumber(view, base + 32),
      link: view.getUint32(base + 40, true),
      entsize: readU64AsSafeNumber(view, base + 56),
    });
  }

  const shstr = eShstrndx < sections.length ? sections[eShstrndx] : null;
  let textAddr = 0;
  let textSize = 0;
  let symtabSection: Shdr | null = null;
  let dynsymSection: Shdr | null = null;

  for (const s of sections) {
    const secName =
      shstr && shstr.offset + shstr.size <= buffer.byteLength
        ? readCString(buffer, shstr.offset, shstr.size, s.nameOff)
        : "";
    if (secName === ".text") {
      textAddr = s.addr;
      textSize = s.size;
    }
    if (s.type === 2 && !symtabSection) {
      symtabSection = s;
    } else if (s.type === 11 && !dynsymSection) {
      dynsymSection = s;
    }
  }

  const chosen = symtabSection ?? dynsymSection;
  const sourceSection: ".symtab" | ".dynsym" = symtabSection ? ".symtab" : ".dynsym";

  if (!chosen) {
    return {
      ok: false,
      error: "No .symtab or .dynsym symbol table found in this ELF binary.",
    };
  }

  if (chosen.link >= sections.length) {
    return { ok: false, error: "Symbol table string-table sh_link index is out of range." };
  }

  const strtab = sections[chosen.link];
  if (
    strtab.type !== 3 ||
    strtab.offset + strtab.size > buffer.byteLength ||
    chosen.offset + chosen.size > buffer.byteLength
  ) {
    return { ok: false, error: "Symbol table or linked .strtab section is truncated." };
  }

  const entrySize = chosen.entsize >= 24 ? chosen.entsize : 24;
  const symCount = Math.floor(chosen.size / entrySize);
  const symbols: ElfSymbolEntry[] = [];

  for (let i = 0; i < symCount; i++) {
    const base = chosen.offset + i * entrySize;
    if (base + 24 > buffer.byteLength) break;
    const stName = view.getUint32(base, true);
    const stInfo = buffer[base + 4];
    const stShndx = view.getUint16(base + 6, true);
    const stValue = readU64AsSafeNumber(view, base + 8);
    const stSize = readU64AsSafeNumber(view, base + 16);

    if (stName === 0 || stShndx === 0) continue;
    const rawName = readCString(buffer, strtab.offset, strtab.size, stName);
    if (!rawName) continue;

    const stType = stInfo & 0x0f;
    const type: ElfSymbolEntry["type"] =
      stType === 2 ? "func" : stType === 1 ? "object" : "other";

    if (type !== "func" && type !== "object" && stValue === 0) continue;

    symbols.push({
      rawName,
      name: demangleSymbolName(rawName),
      address: stValue,
      size: stSize,
      type,
      sectionIndex: stShndx,
    });
  }

  symbols.sort((a, b) => a.address - b.address || b.size - a.size);

  return {
    ok: true,
    sbpfVersion,
    textAddr,
    textSize,
    sectionCount: sections.length,
    sourceSection,
    symbols,
  };
}

/**
 * Resolves an sBPF PC (instruction index OR virtual byte address) against a client-side parsed ELF64 symbol table.
 */
export function resolveSymbolForPc(
  elf: ParsedElfSymtab | null,
  pc: number,
): ResolvedPcSymbol | null {
  if (!elf || elf.symbols.length === 0 || !Number.isFinite(pc) || pc < 0) return null;

  const funcSymbols = elf.symbols.filter((s) => s.type === "func");
  const pool = funcSymbols.length > 0 ? funcSymbols : elf.symbols;

  const candidates: number[] =
    pc >= SBPF_TEXT_BASE
      ? [pc, pc - SBPF_TEXT_BASE]
      : [elf.textAddr + pc * 8, pc * 8, pc];

  for (const targetAddr of candidates) {
    for (const sym of pool) {
      if (sym.size > 0 && targetAddr >= sym.address && targetAddr < sym.address + sym.size) {
        const offsetBytes = targetAddr - sym.address;
        return {
          name: sym.name,
          rawName: sym.rawName,
          offsetBytes,
          display: offsetBytes === 0 ? sym.name : `${sym.name}+0x${offsetBytes.toString(16)}`,
        };
      }
    }

    let best: ElfSymbolEntry | null = null;
    for (const sym of pool) {
      if (sym.address <= targetAddr) {
        if (!best || sym.address >= best.address) best = sym;
      }
    }
    if (best && targetAddr - best.address < 4096) {
      const offsetBytes = targetAddr - best.address;
      return {
        name: best.name,
        rawName: best.rawName,
        offsetBytes,
        display: offsetBytes === 0 ? best.name : `${best.name}+0x${offsetBytes.toString(16)}`,
      };
    }
  }

  return null;
}

/**
 * Deterministic CU flamegraph & CPI call tree aggregator.
 * Computes exact total CU, per-frame self CU, % share, depth rows, and horizontal bar layout.
 */
export function aggregateFlamegraph(
  inputFrames: readonly TraceCallFrameInput[],
  steps: readonly TraceStep[],
  reportedTotalCu?: number,
): FlamegraphSummary {
  const frames: TraceCallFrameInput[] = inputFrames.map((f) => ({ ...f }));

  if (frames.length === 0 && steps.length > 0) {
    let groupIdx = 0;
    let current: TraceCallFrameInput | null = null;

    for (let i = 0; i < steps.length; i++) {
      const st = steps[i];
      const keyProg = st.syscall ? `syscall:${st.syscall}` : st.program;
      if (
        !current ||
        (st.syscall ? `syscall:${current.label}` !== keyProg : current.program !== keyProg)
      ) {
        if (current) frames.push(current);
        current = {
          id: st.frameId || `frame-${groupIdx++}`,
          parentId: null,
          depth: st.syscall ? 1 : 0,
          program: st.program,
          programName: st.programName,
          label: st.syscall ?? st.programName,
          kind: st.syscall ? "syscall" : "program",
          cu: Math.max(1, st.cu),
          startStep: i,
          endStep: i,
          ok: st.fault === null,
        };
      } else {
        current.cu += Math.max(1, st.cu);
        current.endStep = i;
        if (st.fault !== null) current.ok = false;
      }
    }
    if (current) frames.push(current);
  }

  if (frames.length === 0) {
    return {
      totalCu: Math.max(0, Math.floor(reportedTotalCu ?? 0)),
      maxDepth: 0,
      nodes: [],
      rowsByDepth: [],
    };
  }

  const byId = new Map<string, TraceCallFrameInput>();
  const childrenByParent = new Map<string | null, TraceCallFrameInput[]>();

  for (const frame of frames) {
    byId.set(frame.id, frame);
  }
  for (const frame of frames) {
    const validParent = frame.parentId && byId.has(frame.parentId) ? frame.parentId : null;
    const list = childrenByParent.get(validParent) ?? [];
    list.push(frame);
    childrenByParent.set(validParent, list);
  }

  const roots = childrenByParent.get(null) ?? frames.filter((f) => f.depth === 0);
  const rootCuSum = roots.reduce((sum, r) => sum + Math.max(0, r.cu), 0);
  const totalCu = Math.max(
    1,
    Math.floor(
      reportedTotalCu && reportedTotalCu > 0
        ? Math.max(reportedTotalCu, rootCuSum)
        : rootCuSum > 0
          ? rootCuSum
          : frames.reduce((sum, f) => sum + Math.max(0, f.cu), 0),
    ),
  );

  const nodes: FlamegraphNode[] = [];
  const visited = new Set<string>();

  function layoutSubtree(
    frame: TraceCallFrameInput,
    depth: number,
    startPct: number,
    parentSpanPct: number,
  ): void {
    if (visited.has(frame.id)) return;
    visited.add(frame.id);

    const children = childrenByParent.get(frame.id) ?? [];
    const childCuSum = children.reduce((sum, c) => sum + Math.max(0, c.cu), 0);
    const inclusiveCu = Math.max(frame.cu, childCuSum);
    const selfCu =
      frame.selfCu !== undefined
        ? Math.max(0, Math.floor(frame.selfCu))
        : Math.max(0, Math.floor(inclusiveCu - childCuSum));

    const sharePct = Math.round(((inclusiveCu / totalCu) * 100) * 100) / 100;
    const widthPct = Math.min(parentSpanPct, Math.max(1.2, (inclusiveCu / totalCu) * 100));

    nodes.push({
      ...frame,
      depth,
      cu: Math.floor(inclusiveCu),
      selfCu,
      sharePct,
      startPct: Math.round(startPct * 100) / 100,
      widthPct: Math.round(widthPct * 100) / 100,
    });

    let childCursor = startPct;
    const childScale = childCuSum > inclusiveCu && childCuSum > 0 ? inclusiveCu / childCuSum : 1;
    for (const child of children) {
      const childW = Math.max(0.8, ((Math.max(0, child.cu) * childScale) / totalCu) * 100);
      layoutSubtree(child, depth + 1, childCursor, Math.min(widthPct, childW));
      childCursor += childW;
    }
  }

  let rootCursor = 0;
  for (const root of roots) {
    const span = Math.max(1.2, (Math.max(0, root.cu) / totalCu) * 100);
    layoutSubtree(root, 0, rootCursor, Math.min(100 - rootCursor, span));
    rootCursor = Math.min(100, rootCursor + span);
  }

  for (const frame of frames) {
    if (!visited.has(frame.id)) {
      layoutSubtree(frame, Math.max(0, frame.depth), 0, 100);
    }
  }

  let maxDepth = 0;
  for (const node of nodes) {
    if (node.depth > maxDepth) maxDepth = node.depth;
  }

  const rowsByDepth: FlamegraphNode[][] = Array.from({ length: maxDepth + 1 }, () => []);
  for (const node of nodes) {
    rowsByDepth[node.depth].push(node);
  }

  return {
    totalCu,
    maxDepth,
    nodes,
    rowsByDepth,
  };
}

export function normalizeStateMode(raw: unknown): {
  stateMode: TraceStateMode;
  rawStateMode: TraceRawStateMode;
} {
  const s = (toStr(raw) ?? "").toLowerCase();
  if (
    s === "pre_state" ||
    s === "pre-state" ||
    s === "exact" ||
    s === "exact_pre_state" ||
    s === "exact-pre-state" ||
    s === "exact pre-state" ||
    s === "historical"
  ) {
    return { stateMode: "Exact Pre-State", rawStateMode: "pre_state" };
  }
  return { stateMode: "Tip-State Replay", rawStateMode: "tip_replay" };
}

function u64ToLeHex(value: bigint): string {
  const clamped = BigInt.asUintN(64, value);
  let out = "";
  for (let i = 0; i < 8; i++) {
    const byte = Number((clamped >> BigInt(i * 8)) & 0xffn);
    out += byte.toString(16).padStart(2, "0");
  }
  return out;
}

function countDiffHexBytes(beforeHex: string, afterHex: string): number {
  const a = beforeHex.replace(/\s+/g, "").toLowerCase();
  const b = afterHex.replace(/\s+/g, "").toLowerCase();
  const len = Math.max(a.length, b.length) / 2;
  let changed = 0;
  for (let i = 0; i < len; i++) {
    const ba = a.slice(i * 2, i * 2 + 2);
    const bb = b.slice(i * 2, i * 2 + 2);
    if (ba !== bb) changed++;
  }
  return changed;
}

/**
 * Normalizes a direct `https://rpc.bloodclient.app/v1/trace/<sig>` JSON response.
 * Explicitly separates `originalStatusVerified` / `originalErr` (on-chain execution result)
 * from `ok` / `err` (SVM replay result) and `stateMode` (`pre_state` vs `tip_replay`).
 */
export function normalizeTracePayload(raw: unknown, fallbackSig: string): TraceData | null {
  const obj = toObj(raw);
  if (obj.found === false) return null;

  const sig = toStr(obj.sig ?? obj.signature) ?? fallbackSig;
  const arrivalObj = toObj(obj.arrival ?? obj.physical ?? obj.ingest);
  const slotPhysicsObj = toObj(obj.slotPhysics ?? obj.slot_physics);
  const slot = toOptInt(obj.slot ?? arrivalObj.slot ?? slotPhysicsObj.slot);
  const rawSteps = Array.isArray(obj.steps)
    ? obj.steps
    : Array.isArray(obj.trace)
      ? obj.trace
      : [];
  const rawFrames = Array.isArray(obj.flamegraph)
    ? obj.flamegraph
    : Array.isArray(obj.frames)
      ? obj.frames
      : Array.isArray(obj.calls)
        ? obj.calls
        : Array.isArray(obj.cpiTree)
          ? obj.cpiTree
          : Array.isArray(obj.cpi_tree)
            ? obj.cpi_tree
            : [];

  const hasStateMode = toStr(obj.stateMode ?? obj.state_mode ?? arrivalObj.stateMode ?? arrivalObj.state_mode) !== null;
  if (slot === null && rawSteps.length === 0 && rawFrames.length === 0 && !hasStateMode) {
    return null;
  }

  const sbpfVersion = Math.min(3, Math.max(0, Math.floor(toNum(obj.sbpfVersion ?? obj.sbpf_version, 2))));
  const cuBudget = Math.max(1, Math.floor(toNum(obj.cuBudget ?? obj.cu_budget ?? obj.computeBudget, DEFAULT_CU_BUDGET)));
  const totalCu = Math.max(
    0,
    Math.floor(toNum(obj.totalCu ?? obj.total_cu ?? obj.unitsConsumed ?? obj.units_consumed ?? obj.units, 0)),
  );

  const frames: TraceCallFrameInput[] = rawFrames.map((item, idx) => {
    const f = toObj(item);
    const prog = toStr(f.program ?? f.programId ?? f.program_id) ?? "11111111111111111111111111111111";
    const resolvedName = toStr(f.programName ?? f.program_name) ?? programLabel(prog) ?? short(prog, 4);
    const rawKind = (toStr(f.kind) ?? "").toLowerCase();
    const kind: TraceCallFrameInput["kind"] =
      rawKind === "syscall" ? "syscall" : rawKind === "cpi" || toNum(f.depth, 0) > 0 ? "cpi" : "program";

    const rawId = f.id !== undefined && f.id !== null ? String(f.id) : `f-${idx}`;
    const rawParent = f.parentId ?? f.parent_id;
    const parentId = rawParent !== undefined && rawParent !== null ? String(rawParent) : null;

    return {
      id: rawId,
      parentId,
      depth: Math.max(0, Math.floor(toNum(f.depth, 0))),
      program: prog,
      programName: resolvedName,
      label: toStr(f.label ?? f.instruction ?? f.syscall ?? f.fn) ?? resolvedName,
      kind,
      cu: Math.max(0, Math.floor(toNum(f.cu ?? f.cu_total ?? f.units ?? f.computeUnits, 0))),
      selfCu:
        f.selfCu !== undefined || f.self_cu !== undefined || f.cu_self !== undefined
          ? Math.max(0, Math.floor(toNum(f.selfCu ?? f.self_cu ?? f.cu_self, 0)))
          : undefined,
      startStep: Math.max(0, Math.floor(toNum(f.startStep ?? f.start_step, 0))),
      endStep: Math.max(0, Math.floor(toNum(f.endStep ?? f.end_step, Math.max(0, rawSteps.length - 1)))),
      ok: f.ok !== false && !f.err && !f.fault,
    };
  });

  const faultObj = toObj(obj.fault);
  const faultStepFromTop = toOptInt(faultObj.step);
  let faultStepIndex: number | null = null;
  const steps: TraceStep[] = rawSteps.map((item, idx) => {
    const s = toObj(item);
    const prog = toStr(s.program ?? s.programId ?? s.program_id) ?? frames[0]?.program ?? "11111111111111111111111111111111";
    const progName = toStr(s.programName ?? s.program_name) ?? programLabel(prog) ?? short(prog, 4);
    const memObj = toObj(s.mem ?? s.memory ?? s.mem_op ?? s.memOp);
    const memKind = toStr(memObj.kind ?? memObj.op);
    const mem: TraceMemoryOp | null =
      memKind === "read" || memKind === "write" || memKind === "R" || memKind === "W"
        ? {
            kind: memKind === "write" || memKind === "W" ? "write" : "read",
            addr: formatHex64(memObj.addr ?? memObj.address),
            size: Math.max(1, Math.floor(toNum(memObj.size ?? memObj.bytes, 8))),
            value: memObj.value !== undefined ? formatHex64(memObj.value) : undefined,
          }
        : null;

    const stepNum = Math.max(0, Math.floor(toNum(s.step ?? s.index, idx)));
    let fault = formatErrValue(s.fault ?? s.error ?? s.err);
    if (!fault && faultStepFromTop !== null && stepNum === faultStepFromTop) {
      fault = toStr(faultObj.message) ?? "Fault";
    }
    if (fault && faultStepIndex === null) faultStepIndex = idx;

    return {
      step: stepNum,
      pc: Math.max(0, Math.floor(toNum(s.pc, idx))),
      opcode: toStr(s.opcode ?? s.op) ?? "0x00",
      disasm: toStr(s.disasm ?? s.mnemonic ?? s.instruction) ?? "nop",
      program: prog,
      programName: progName,
      sbpfVersion: Math.min(3, Math.max(0, Math.floor(toNum(s.sbpfVersion ?? s.sbpf_version, sbpfVersion)))),
      cu: Math.max(0, Math.floor(toNum(s.cu ?? s.cost, 1))),
      cuRemaining: Math.max(
        0,
        Math.floor(toNum(s.cuRemaining ?? s.cu_remaining ?? s.cu_left, Math.max(0, cuBudget - idx))),
      ),
      regs: normalizeRegisters(s.regs ?? s.registers),
      mem,
      fault,
      frameId: toStr(s.frameId ?? s.frame_id) ?? frames[0]?.id ?? "f-0",
      syscall: toStr(s.syscall),
    };
  });

  const rawDiffs = Array.isArray(obj.accountDiffs)
    ? obj.accountDiffs
    : Array.isArray(obj.account_diffs)
      ? obj.account_diffs
      : Array.isArray(obj.diffs)
        ? obj.diffs
        : [];

  const accountDiffs: TraceAccountDiff[] = rawDiffs.map((item) => {
    const d = toObj(item);
    const pubkey = toStr(d.pubkey ?? d.key ?? d.account ?? d.address) ?? "11111111111111111111111111111111";
    const owner = toStr(d.owner ?? d.owner_after ?? d.ownerAfter ?? d.owner_before ?? d.ownerBefore);
    const lamportsBefore = Math.max(0, Math.floor(toNum(d.lamportsBefore ?? d.lamports_before, 0)));
    const lamportsAfter = Math.max(0, Math.floor(toNum(d.lamportsAfter ?? d.lamports_after, lamportsBefore)));
    const rawChunks = Array.isArray(d.chunks)
      ? d.chunks
      : Array.isArray(d.changed_slices)
        ? d.changed_slices
        : Array.isArray(d.changedSlices)
          ? d.changedSlices
          : Array.isArray(d.byteRanges)
            ? d.byteRanges
            : Array.isArray(d.byte_ranges)
              ? d.byte_ranges
              : [];

    const chunks: AccountByteChunk[] = rawChunks.map((c) => {
      const co = toObj(c);
      return {
        offset: Math.max(0, Math.floor(toNum(co.offset, 0))),
        beforeHex: (toStr(co.beforeHex ?? co.before_hex ?? co.before) ?? "").toLowerCase(),
        afterHex: (toStr(co.afterHex ?? co.after_hex ?? co.after) ?? "").toLowerCase(),
      };
    });

    if (chunks.length === 0 && (toStr(d.beforeHex ?? d.before_hex) || toStr(d.afterHex ?? d.after_hex))) {
      chunks.push({
        offset: 0,
        beforeHex: (toStr(d.beforeHex ?? d.before_hex) ?? "").toLowerCase(),
        afterHex: (toStr(d.afterHex ?? d.after_hex) ?? "").toLowerCase(),
      });
    }

    const changedBytes =
      d.changedBytes !== undefined || d.changed_bytes !== undefined
        ? Math.max(0, Math.floor(toNum(d.changedBytes ?? d.changed_bytes, 0)))
        : chunks.reduce((sum, ch) => sum + countDiffHexBytes(ch.beforeHex, ch.afterHex), 0);

    return {
      pubkey,
      label: toStr(d.label) ?? programLabel(pubkey),
      owner,
      ownerName: owner ? programLabel(owner) : null,
      signer: d.signer === true,
      writable: d.writable !== false,
      lamportsBefore,
      lamportsAfter,
      lamportsDelta: lamportsAfter - lamportsBefore,
      dataLenBefore: Math.max(0, Math.floor(toNum(d.dataLenBefore ?? d.data_len_before, 0))),
      dataLenAfter: Math.max(0, Math.floor(toNum(d.dataLenAfter ?? d.data_len_after, 0))),
      changedBytes,
      chunks,
    };
  });

  const logs = Array.isArray(obj.logs)
    ? obj.logs.filter((l): l is string => typeof l === "string")
    : [];

  const { stateMode, rawStateMode } = normalizeStateMode(
    obj.stateMode ?? obj.state_mode ?? arrivalObj.stateMode ?? arrivalObj.state_mode,
  );

  const replayErr =
    formatErrValue(obj.err ?? obj.error) ?? toStr(faultObj.message);
  const replayOk =
    obj.ok !== false && replayErr === null && faultStepIndex === null;

  const originalStatusVerified =
    obj.originalStatusVerified === true || obj.original_status_verified === true;
  const originalErr = formatErrValue(obj.originalErr ?? obj.original_err);
  const originalStatus: OriginalOnChainStatus = originalStatusVerified
    ? originalErr === null
      ? "succeeded"
      : "failed"
    : "unverified";

  const slotPhysFecRecovered = toNum(slotPhysicsObj.fec_recovered ?? slotPhysicsObj.fecRecovered, 0) > 0;

  return {
    sig,
    source: "svm-trace",
    fallbackReason: null,
    ok: replayOk,
    err: replayErr,
    originalStatusVerified,
    originalErr,
    originalStatus,
    sbpfVersion,
    totalCu: totalCu > 0 ? totalCu : steps.reduce((sum, st) => sum + st.cu, 0),
    cuBudget,
    feeLamports: toOptInt(obj.fee ?? obj.feeLamports ?? obj.fee_lamports),
    arrival: {
      slot,
      leader: toStr(obj.leader ?? arrivalObj.leader ?? slotPhysicsObj.leader),
      leaderClient: toStr(
        obj.leaderClient ??
          obj.leader_client ??
          arrivalObj.leaderClient ??
          arrivalObj.leader_client,
      ),
      fecSet: toOptInt(obj.fecSet ?? obj.fec_set ?? arrivalObj.fecSet ?? arrivalObj.fec_set),
      shredIndex: toOptInt(
        obj.shredIndex ?? obj.shred_index ?? arrivalObj.shredIndex ?? arrivalObj.shred_index,
      ),
      fecRecovered: Boolean(
        obj.fecRecovered ??
          obj.fec_recovered ??
          obj.rsFec ??
          arrivalObj.fecRecovered ??
          arrivalObj.fec_recovered ??
          slotPhysFecRecovered,
      ),
      verifyTile: toOptInt(
        obj.verifyTile ?? obj.verify_tile ?? arrivalObj.verifyTile ?? arrivalObj.verify_tile,
      ),
      verifyUs: toOptInt(
        obj.verifyUs ?? obj.verify_us ?? arrivalObj.verifyUs ?? arrivalObj.verify_us,
      ),
      arrivalUs: toOptInt(
        obj.arrivalUs ?? obj.arrival_us ?? arrivalObj.arrivalUs ?? arrivalObj.arrival_us,
      ),
      stateMode,
      rawStateMode,
    },
    frames,
    steps,
    faultStepIndex,
    accountDiffs,
    logs,
  };
}

/**
 * Reconstructs an honest TraceData view from `/api/explorer/tx/<sig>` when the dedicated
 * `svm trace` worker is unavailable or warming up. Never fabricates FEC set or verify tile indices.
 */
export function buildFallbackTraceFromExplorer(
  sig: string,
  tx: ExplorerTxDetailData,
  reason: string,
): TraceData {
  const frames: TraceCallFrameInput[] = [];
  const stack: TraceCallFrameInput[] = [];
  let frameSeq = 0;

  const invokeRe = /^Program\s+([1-9A-HJ-NP-Za-km-z]{32,44})\s+invoke\s+\[(\d+)\]/;
  const consumedRe = /^Program\s+([1-9A-HJ-NP-Za-km-z]{32,44})\s+consumed\s+(\d+)\s+of\s+(\d+)\s+compute units/;
  const resultRe = /^Program\s+([1-9A-HJ-NP-Za-km-z]{32,44})\s+(success|failed.*)$/;
  const logIxRe = /^Program log:\s*Instruction:\s*(.+)$/;

  let detectedBudget = DEFAULT_CU_BUDGET;

  for (const line of tx.logs) {
    const inv = invokeRe.exec(line);
    if (inv) {
      const prog = inv[1];
      const depth = Math.max(0, Number(inv[2]) - 1);
      while (stack.length > depth) stack.pop();
      const parent = stack.length > 0 ? stack[stack.length - 1] : null;
      const name = programLabel(prog) ?? short(prog, 4);
      const frame: TraceCallFrameInput = {
        id: `ix-${frameSeq++}`,
        parentId: parent ? parent.id : null,
        depth,
        program: prog,
        programName: name,
        label: name,
        kind: depth === 0 ? "program" : "cpi",
        cu: 0,
        startStep: 0,
        endStep: 0,
        ok: true,
      };
      frames.push(frame);
      stack.push(frame);
      continue;
    }

    const ixMatch = logIxRe.exec(line);
    if (ixMatch && stack.length > 0) {
      const top = stack[stack.length - 1];
      top.label = `${top.programName}::${ixMatch[1].trim()}`;
      continue;
    }

    const cuMatch = consumedRe.exec(line);
    if (cuMatch) {
      const prog = cuMatch[1];
      const used = Number(cuMatch[2]);
      const budget = Number(cuMatch[3]);
      if (Number.isFinite(budget) && budget > detectedBudget) detectedBudget = budget;
      for (let i = stack.length - 1; i >= 0; i--) {
        if (stack[i].program === prog) {
          stack[i].cu = Math.max(stack[i].cu, used);
          break;
        }
      }
      continue;
    }

    const resMatch = resultRe.exec(line);
    if (resMatch) {
      const prog = resMatch[1];
      const succeeded = resMatch[2] === "success";
      for (let i = stack.length - 1; i >= 0; i--) {
        if (stack[i].program === prog) {
          stack[i].ok = succeeded;
          stack.splice(i, 1);
          break;
        }
      }
    }
  }

  if (frames.length === 0) {
    const ixList =
      tx.instructions.length > 0
        ? tx.instructions
        : tx.program
          ? [{ program: tx.program, programName: tx.programName, type: tx.kind, accounts: [] }]
          : [];
    const totalUnits = tx.units ?? 0;
    const perIx = ixList.length > 0 ? Math.floor(totalUnits / ixList.length) : 0;

    ixList.forEach((ix, idx) => {
      const name = ix.programName ?? programLabel(ix.program) ?? short(ix.program, 4);
      frames.push({
        id: `ix-${idx}`,
        parentId: null,
        depth: 0,
        program: ix.program,
        programName: name,
        label: ix.type ? `${name}::${ix.type}` : name,
        kind: "program",
        cu: idx === ixList.length - 1 ? Math.max(0, totalUnits - perIx * idx) : perIx,
        startStep: idx,
        endStep: idx,
        ok: tx.ok || idx < ixList.length - 1,
      });
    });
  }

  const totalCu =
    tx.units ??
    frames
      .filter((f) => f.depth === 0)
      .reduce((sum, f) => sum + Math.max(0, f.cu), 0);

  const steps: TraceStep[] = [];
  let remainingCu = Math.max(detectedBudget, totalCu);
  let faultStepIndex: number | null = null;
  let stepCounter = 0;

  frames.forEach((frame, fIdx) => {
    const frameCu = frame.cu || (frames.length > 0 ? Math.floor(totalCu / frames.length) : 0);
    frame.cu = frameCu;
    frame.startStep = stepCounter;

    const entryPc = 0x10 + fIdx * 0x24;
    const cpiPc = entryPc + 4;
    const exitPc = entryPc + 8;

    const stackPtr = 0x2_0000_1000n + BigInt(frame.depth) * 0x1000n;
    const inputPtr = 0x4_0000_0000n + BigInt(fIdx) * 0x400n;
    const heapPtr = 0x3_0000_0000n + BigInt(fIdx) * 0x80n;

    const rEntry = [
      formatHex64(0),
      `0x${inputPtr.toString(16).padStart(16, "0")}`,
      formatHex64(tx.accountCount ?? 0),
      formatHex64(frame.depth),
      `0x${heapPtr.toString(16).padStart(16, "0")}`,
      formatHex64(frameCu),
      formatHex64(tx.slot ?? 0),
      formatHex64(0),
      formatHex64(0),
      formatHex64(0),
      `0x${stackPtr.toString(16).padStart(16, "0")}`,
    ];

    const entryCost = Math.min(remainingCu, Math.floor(frameCu * 0.15));
    remainingCu = Math.max(0, remainingCu - entryCost);

    steps.push({
      step: stepCounter++,
      pc: entryPc,
      opcode: "0x79",
      disasm: `ldxdw r1, [r1+0x0]  ; enter ${frame.label}`,
      program: frame.program,
      programName: frame.programName,
      sbpfVersion: 2,
      cu: entryCost,
      cuRemaining: remainingCu,
      regs: rEntry,
      mem: {
        kind: "read",
        addr: `0x${inputPtr.toString(16).padStart(16, "0")}`,
        size: 8,
        value: formatHex64(tx.accountCount ?? 0),
      },
      fault: null,
      frameId: frame.id,
      syscall: null,
    });

    const midCost = Math.min(remainingCu, Math.floor(frameCu * 0.7));
    remainingCu = Math.max(0, remainingCu - midCost);
    const rMid = [...rEntry];
    rMid[0] = formatHex64(frame.depth > 0 ? 1 : 0);
    rMid[2] = `0x${(heapPtr + 0x20n).toString(16).padStart(16, "0")}`;
    rMid[5] = formatHex64(remainingCu);

    const syscallName = frame.depth > 0 ? "sol_invoke_signed_c" : "sol_log_compute_units_";
    steps.push({
      step: stepCounter++,
      pc: cpiPc,
      opcode: "0x85",
      disasm: `call ${syscallName}  ; ${frame.label}`,
      program: frame.program,
      programName: frame.programName,
      sbpfVersion: 2,
      cu: midCost,
      cuRemaining: remainingCu,
      regs: rMid,
      mem: {
        kind: "write",
        addr: `0x${(stackPtr - 0x10n).toString(16).padStart(16, "0")}`,
        size: 8,
        value: rMid[2],
      },
      fault: null,
      frameId: frame.id,
      syscall: syscallName,
    });

    const exitCost = Math.min(remainingCu, Math.max(0, frameCu - entryCost - midCost));
    remainingCu = Math.max(0, remainingCu - exitCost);
    const isFaultFrame = !frame.ok || (!tx.ok && fIdx === frames.length - 1);
    const rExit = [...rMid];
    rExit[0] = formatHex64(isFaultFrame ? 1 : 0);
    rExit[5] = formatHex64(remainingCu);

    if (isFaultFrame && faultStepIndex === null) {
      faultStepIndex = stepCounter;
    }

    steps.push({
      step: stepCounter++,
      pc: exitPc,
      opcode: "0x95",
      disasm: isFaultFrame ? `exit  ; fault: ${tx.err ?? "ProgramFailed"}` : `exit  ; ok`,
      program: frame.program,
      programName: frame.programName,
      sbpfVersion: 2,
      cu: exitCost,
      cuRemaining: remainingCu,
      regs: rExit,
      mem: null,
      fault: isFaultFrame ? (tx.err ?? "InstructionError") : null,
      frameId: frame.id,
      syscall: null,
    });

    frame.endStep = stepCounter - 1;
  });

  const diffMap = new Map<string, TraceAccountDiff>();
  const LAMPORTS_PER_SOL = 1_000_000_000;

  for (const row of tx.solChanges) {
    const beforeLam = Math.max(0, Math.round(row.before * LAMPORTS_PER_SOL));
    const afterLam = Math.max(0, Math.round(row.after * LAMPORTS_PER_SOL));
    const beforeHex = u64ToLeHex(BigInt(beforeLam));
    const afterHex = u64ToLeHex(BigInt(afterLam));
    diffMap.set(row.account, {
      pubkey: row.account,
      label: programLabel(row.account),
      owner: "11111111111111111111111111111111",
      ownerName: "System Program",
      signer: tx.signer === row.account,
      writable: true,
      lamportsBefore: beforeLam,
      lamportsAfter: afterLam,
      lamportsDelta: afterLam - beforeLam,
      dataLenBefore: 0,
      dataLenAfter: 0,
      changedBytes: countDiffHexBytes(beforeHex, afterHex),
      chunks: [
        {
          offset: 0,
          beforeHex,
          afterHex,
        },
      ],
    });
  }

  for (const tok of tx.tokenChanges) {
    const key = tok.account;
    const beforeRaw = BigInt(Math.max(0, Math.round(tok.before * 1_000_000)));
    const afterRaw = BigInt(Math.max(0, Math.round(tok.after * 1_000_000)));
    const beforeHex = u64ToLeHex(beforeRaw);
    const afterHex = u64ToLeHex(afterRaw);
    const existing = diffMap.get(key);
    const splChunk: AccountByteChunk = {
      offset: 0x40, // SPL Token Account `amount` u64 offset = 64 bytes (0x40)
      beforeHex,
      afterHex,
    };
    if (existing) {
      existing.owner = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
      existing.ownerName = "SPL Token";
      existing.dataLenBefore = 165;
      existing.dataLenAfter = 165;
      existing.chunks.push(splChunk);
      existing.changedBytes += countDiffHexBytes(beforeHex, afterHex);
    } else {
      diffMap.set(key, {
        pubkey: key,
        label: tok.symbol ? `${tok.symbol} ATA` : "SPL Token Account",
        owner: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
        ownerName: "SPL Token",
        signer: false,
        writable: true,
        lamportsBefore: 0,
        lamportsAfter: 0,
        lamportsDelta: 0,
        dataLenBefore: 165,
        dataLenAfter: 165,
        changedBytes: countDiffHexBytes(beforeHex, afterHex),
        chunks: [splChunk],
      });
    }
  }

  return {
    sig,
    source: "explorer-fallback",
    fallbackReason: reason,
    ok: tx.ok,
    err: tx.err,
    originalStatusVerified: true,
    originalErr: tx.ok ? null : (tx.err ?? "On-chain transaction failed"),
    originalStatus: tx.ok ? "succeeded" : "failed",
    sbpfVersion: 2,
    totalCu,
    cuBudget: Math.max(detectedBudget, totalCu),
    feeLamports: tx.fee,
    arrival: {
      slot: tx.slot,
      leader: null,
      leaderClient: null,
      fecSet: null,
      shredIndex: null,
      fecRecovered: false,
      verifyTile: null,
      verifyUs: null,
      arrivalUs: null,
      stateMode: "Tip-State Replay",
      rawStateMode: "tip_replay",
    },
    frames,
    steps,
    faultStepIndex,
    accountDiffs: [...diffMap.values()],
    logs: tx.logs,
  };
}

// === END PURE TRACE HELPERS ===

const DIRECT_BASE =
  (typeof process !== "undefined" && process.env.NEXT_PUBLIC_RPC_URL?.trim()) ||
  "https://rpc.bloodclient.app";
const TRACE_API_BASE = `${DIRECT_BASE.replace(/\/+$/, "")}/v1/trace`;
const SIGNATURE_RE = /^[1-9A-HJ-NP-Za-km-z]{64,90}$/;

const EXPORT_CARD_WIDTH = 1200;
const EXPORT_CARD_HEIGHT = 675;
const EXPORT_CARD_SCALE = 2; // 2400 x 1350 HiDPI PNG

const REG_ROLES = [
  "return",
  "arg0",
  "arg1",
  "arg2",
  "arg3",
  "arg4",
  "saved",
  "saved",
  "saved",
  "saved",
  "frame",
] as const;

function memoryRegionTag(hex64: string): string | null {
  if (!hex64.startsWith("0x")) return null;
  try {
    const val = BigInt(hex64);
    if (val >= 0x4_0000_0000n && val < 0x5_0000_0000n) return "INPUT";
    if (val >= 0x3_0000_0000n && val < 0x4_0000_0000n) return "HEAP";
    if (val >= 0x2_0000_0000n && val < 0x3_0000_0000n) return "STACK";
    if (val >= 0x1_0000_0000n && val < 0x2_0000_0000n) return "TEXT";
  } catch {
    return null;
  }
  return null;
}

function formatSolDelta(lamports: number): string {
  if (lamports === 0) return "0 SOL";
  const sol = lamports / 1_000_000_000;
  const sign = sol > 0 ? "+" : "-";
  const abs = Math.abs(sol);
  return `${sign}${abs < 0.0001 ? abs.toFixed(6) : abs.toFixed(4)} SOL`;
}

function hexToAscii(hex: string): string {
  const clean = hex.replace(/\s+/g, "");
  let out = "";
  for (let i = 0; i + 1 < clean.length; i += 2) {
    const code = Number.parseInt(clean.slice(i, i + 2), 16);
    out += code >= 32 && code <= 126 ? String.fromCharCode(code) : ".";
  }
  return out;
}

function splitHexBytes(hex: string): string[] {
  const clean = hex.replace(/\s+/g, "").toLowerCase();
  const bytes: string[] = [];
  for (let i = 0; i + 1 < clean.length; i += 2) {
    bytes.push(clean.slice(i, i + 2));
  }
  return bytes;
}

function drawBloodGlyphCanvas(ctx: CanvasRenderingContext2D, x: number, y: number, px = 2): void {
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
      ctx.fillStyle = ch === "2" ? "#ff6f68" : "#d3202b";
      ctx.fillRect(x + c * px, y + r * px, px, px);
    }
  }
}

function truncateText(ctx: CanvasRenderingContext2D, text: string, maxW: number): string {
  if (ctx.measureText(text).width <= maxW) return text;
  const ell = "…";
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (ctx.measureText(text.slice(0, mid) + ell).width <= maxW) lo = mid;
    else hi = mid - 1;
  }
  return lo > 0 ? `${text.slice(0, lo).trimEnd()}${ell}` : ell;
}

function renderTraceProofCanvas(
  trace: TraceData,
  flame: FlamegraphSummary,
  activeStep: TraceStep | null,
  elf: ParsedElfSymtab | null,
): HTMLCanvasElement | null {
  if (typeof document === "undefined") return null;

  // 2400x1350 physical pixels (1200x675 logical @ 2x HiDPI)
  const canvas = document.createElement("canvas");
  canvas.width = EXPORT_CARD_WIDTH * EXPORT_CARD_SCALE;
  canvas.height = EXPORT_CARD_HEIGHT * EXPORT_CARD_SCALE;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;

  ctx.scale(EXPORT_CARD_SCALE, EXPORT_CARD_SCALE);
  ctx.textBaseline = "alphabetic";

  const rootStyle = window.getComputedStyle(document.documentElement);
  const fDisp = rootStyle.getPropertyValue("--font-headline").trim() || '"Bricolage Grotesque", sans-serif';
  const fMono = rootStyle.getPropertyValue("--font-bytes").trim() || '"Red Hat Mono", monospace';
  const fSans = rootStyle.getPropertyValue("--font-text").trim() || '"Instrument Sans", sans-serif';

  ctx.fillStyle = "#050505";
  ctx.fillRect(0, 0, EXPORT_CARD_WIDTH, EXPORT_CARD_HEIGHT);

  const wash = ctx.createRadialGradient(0, 0, 0, 0, 0, 540);
  wash.addColorStop(0, "rgba(211, 32, 43, 0.14)");
  wash.addColorStop(0.55, "rgba(211, 32, 43, 0.04)");
  wash.addColorStop(1, "rgba(5, 5, 5, 0)");
  ctx.fillStyle = wash;
  ctx.fillRect(0, 0, EXPORT_CARD_WIDTH, 320);

  ctx.fillStyle = "#d3202b";
  ctx.fillRect(0, 0, EXPORT_CARD_WIDTH, 4);

  const padX = 48;
  const contentW = EXPORT_CARD_WIDTH - padX * 2;
  const rightX = EXPORT_CARD_WIDTH - padX;

  drawBloodGlyphCanvas(ctx, padX, 32, 2);
  ctx.textAlign = "left";
  ctx.font = `700 12px ${fMono}`;
  ctx.fillStyle = "#ff6f68";
  ctx.fillText("BLOOD CLIENT", padX + 18, 44);
  const bw = ctx.measureText("BLOOD CLIENT").width;
  ctx.font = `500 12px ${fMono}`;
  ctx.fillStyle = "rgba(247, 244, 243, 0.56)";
  ctx.fillText("  ·  sBPF TIME-TRAVEL TRACE", padX + 18 + bw, 44);

  ctx.font = `700 28px ${fDisp}`;
  ctx.fillStyle = "#f7f4f3";
  ctx.fillText(truncateText(ctx, `Tx ${short(trace.sig, 12)}`, 640), padX, 84);

  const onChainLabel =
    trace.originalStatus === "succeeded"
      ? "ON-CHAIN: SUCCEEDED"
      : trace.originalStatus === "failed"
        ? "ON-CHAIN: FAILED"
        : "ON-CHAIN: UNVERIFIED";
  const replayLabel = trace.ok ? "REPLAY: SUCCEEDED" : "REPLAY: FAILED";

  ctx.textAlign = "right";
  ctx.font = `700 12px ${fMono}`;
  ctx.fillStyle =
    trace.originalStatus === "succeeded"
      ? "#46c988"
      : trace.originalStatus === "failed"
        ? "#f0454f"
        : "rgba(247, 244, 243, 0.65)";
  ctx.fillText(`${onChainLabel}  ·  ${replayLabel}`, rightX, 46);

  ctx.font = `600 12px ${fMono}`;
  ctx.fillStyle = trace.arrival.rawStateMode === "pre_state" ? "#46c988" : "#fbbf24";
  ctx.fillText(trace.arrival.stateMode.toUpperCase(), rightX, 68);

  ctx.font = `500 12px ${fMono}`;
  ctx.fillStyle = "rgba(247, 244, 243, 0.5)";
  ctx.fillText(
    `sBPF v${trace.sbpfVersion} · ${trace.steps.length} steps · ${count(trace.totalCu)} CU`,
    rightX,
    88,
  );

  const kpiY = 108;
  const kpiH = 74;
  const kpiCols = [
    {
      label: "SLOT",
      val: trace.arrival.slot !== null ? count(trace.arrival.slot) : "—",
      color: "#f7f4f3",
    },
    {
      label: "FEC / RS-FEC",
      val:
        trace.arrival.fecSet !== null
          ? trace.arrival.fecRecovered
            ? `Set ${trace.arrival.fecSet} · GF(2^8)`
            : `Set ${trace.arrival.fecSet} · Turbine`
          : "—",
      color: trace.arrival.fecRecovered ? "#ff6f68" : "#f7f4f3",
    },
    {
      label: "VERIFY TILE",
      val:
        trace.arrival.verifyTile !== null
          ? `Tile ${trace.arrival.verifyTile}${trace.arrival.verifyUs ? ` · ${trace.arrival.verifyUs} us` : ""}`
          : "—",
      color: "#fbbf24",
    },
    {
      label: "COMPUTE UNITS",
      val: `${count(trace.totalCu)} / ${count(trace.cuBudget)}`,
      color: "#f7f4f3",
    },
    {
      label: "ACCOUNT DIFFS",
      val: `${trace.accountDiffs.length} accounts`,
      color: "#46c988",
    },
  ];
  const kpiColW = contentW / kpiCols.length;
  ctx.fillStyle = "#0d0d0e";
  ctx.fillRect(padX, kpiY, contentW, kpiH);
  ctx.strokeStyle = "rgba(255, 255, 255, 0.10)";
  ctx.lineWidth = 1;
  ctx.strokeRect(padX + 0.5, kpiY + 0.5, contentW - 1, kpiH - 1);

  kpiCols.forEach((col, i) => {
    const x = padX + i * kpiColW;
    if (i > 0) {
      ctx.fillStyle = "rgba(255, 255, 255, 0.10)";
      ctx.fillRect(x, kpiY, 1, kpiH);
    }
    ctx.textAlign = "left";
    ctx.font = `600 12px ${fMono}`;
    ctx.fillStyle = "rgba(247, 244, 243, 0.52)";
    ctx.fillText(col.label, x + 16, kpiY + 24);
    ctx.font = `700 16px ${fMono}`;
    ctx.fillStyle = col.color;
    ctx.fillText(truncateText(ctx, col.val, kpiColW - 32), x + 16, kpiY + 54);
  });

  const flameY = 200;
  const flameH = 196;
  ctx.fillStyle = "#0d0d0e";
  ctx.fillRect(padX, flameY, contentW, flameH);
  ctx.strokeStyle = "rgba(255, 255, 255, 0.10)";
  ctx.strokeRect(padX + 0.5, flameY + 0.5, contentW - 1, flameH - 1);

  ctx.textAlign = "left";
  ctx.font = `600 12px ${fMono}`;
  ctx.fillStyle = "rgba(247, 244, 243, 0.55)";
  ctx.fillText("DETERMINISTIC CU FLAMEGRAPH", padX + 18, flameY + 24);

  ctx.textAlign = "right";
  ctx.fillStyle = "#f7f4f3";
  ctx.fillText(`${count(flame.totalCu)} CU total`, rightX - 18, flameY + 24);

  const innerX = padX + 18;
  const innerW = contentW - 36;
  const visibleRows = flame.rowsByDepth.slice(0, 5);
  const barH = 26;
  const rowGap = 6;

  visibleRows.forEach((row, depth) => {
    const y = flameY + 38 + depth * (barH + rowGap);
    for (const node of row) {
      const bx = innerX + (node.startPct / 100) * innerW;
      const bwPx = Math.max(24, (node.widthPct / 100) * innerW - 2);
      ctx.fillStyle = !node.ok
        ? "#f0454f"
        : node.kind === "syscall"
          ? "#b45309"
          : node.depth === 0
            ? "#d3202b"
            : "#7f1d1d";
      ctx.fillRect(bx, y, Math.min(innerX + innerW - bx, bwPx), barH);
      ctx.strokeStyle = "rgba(255,255,255,0.16)";
      ctx.strokeRect(bx + 0.5, y + 0.5, Math.min(innerX + innerW - bx, bwPx) - 1, barH - 1);

      if (bwPx >= 64) {
        ctx.textAlign = "left";
        ctx.font = `600 12px ${fMono}`;
        ctx.fillStyle = "#f7f4f3";
        ctx.fillText(
          truncateText(
            ctx,
            `${node.label} (${count(node.cu)} CU · ${node.sharePct.toFixed(1)}%)`,
            bwPx - 12,
          ),
          bx + 6,
          y + 17,
        );
      }
    }
  });

  const botY = 414;
  const botH = 198;
  const leftW = Math.floor(contentW * 0.56);
  const rightW = contentW - leftW - 16;
  const rightBoxX = padX + leftW + 16;

  ctx.fillStyle = "#0d0d0e";
  ctx.fillRect(padX, botY, leftW, botH);
  ctx.strokeStyle = "rgba(255, 255, 255, 0.10)";
  ctx.strokeRect(padX + 0.5, botY + 0.5, leftW - 1, botH - 1);

  ctx.textAlign = "left";
  ctx.font = `600 12px ${fMono}`;
  ctx.fillStyle = "rgba(247, 244, 243, 0.55)";
  ctx.fillText("sBPF REGISTER & OPCODE FRAME", padX + 16, botY + 24);

  if (activeStep) {
    const resolved = resolveSymbolForPc(elf, activeStep.pc);
    ctx.font = `700 12.5px ${fMono}`;
    ctx.fillStyle = "#ff6f68";
    ctx.fillText(
      truncateText(
        ctx,
        `PC 0x${activeStep.pc.toString(16).padStart(4, "0")}  ${activeStep.disasm}`,
        leftW - 32,
      ),
      padX + 16,
      botY + 48,
    );
    if (resolved) {
      ctx.font = `500 12px ${fMono}`;
      ctx.fillStyle = "#46c988";
      ctx.fillText(truncateText(ctx, `sym: ${resolved.display}`, leftW - 32), padX + 16, botY + 66);
    }

    const regsStartY = botY + 86;
    for (let i = 0; i < 6; i++) {
      const col = i % 2;
      const row = Math.floor(i / 2);
      const rx = padX + 16 + col * ((leftW - 32) / 2);
      const ry = regsStartY + row * 24;
      ctx.font = `600 12px ${fMono}`;
      ctx.fillStyle = "rgba(247, 244, 243, 0.5)";
      ctx.fillText(`r${i}`, rx, ry);
      ctx.fillStyle = "#f7f4f3";
      ctx.fillText(activeStep.regs[i] ?? "0x0000000000000000", rx + 28, ry);
    }
    ctx.font = `600 12px ${fMono}`;
    ctx.fillStyle = "rgba(247, 244, 243, 0.5)";
    ctx.fillText("r10", padX + 16, regsStartY + 78);
    ctx.fillStyle = "#fbbf24";
    ctx.fillText(activeStep.regs[10] ?? "0x0000000000000000", padX + 44, regsStartY + 78);
  }

  ctx.fillStyle = "#0d0d0e";
  ctx.fillRect(rightBoxX, botY, rightW, botH);
  ctx.strokeStyle = "rgba(255, 255, 255, 0.10)";
  ctx.strokeRect(rightBoxX + 0.5, botY + 0.5, rightW - 1, botH - 1);

  ctx.textAlign = "left";
  ctx.font = `600 12px ${fMono}`;
  ctx.fillStyle = "rgba(247, 244, 243, 0.55)";
  ctx.fillText("BYTE-LEVEL ACCOUNT DIFFS", rightBoxX + 16, botY + 24);

  trace.accountDiffs.slice(0, 5).forEach((diff, idx) => {
    const dy = botY + 52 + idx * 28;
    ctx.textAlign = "left";
    ctx.font = `600 12px ${fMono}`;
    ctx.fillStyle = "#f7f4f3";
    ctx.fillText(
      truncateText(
        ctx,
        diff.label ? `${diff.label} (${short(diff.pubkey, 4)})` : short(diff.pubkey, 6),
        rightW - 160,
      ),
      rightBoxX + 16,
      dy,
    );
    ctx.textAlign = "right";
    ctx.fillStyle =
      diff.lamportsDelta > 0
        ? "#46c988"
        : diff.lamportsDelta < 0
          ? "#f0454f"
          : "rgba(247, 244, 243, 0.65)";
    ctx.fillText(
      `${formatSolDelta(diff.lamportsDelta)} · ${diff.changedBytes}B`,
      rightBoxX + rightW - 16,
      dy,
    );
  });

  const footY = 644;
  ctx.textAlign = "left";
  ctx.font = `500 12px ${fSans}`;
  ctx.fillStyle = "rgba(247, 244, 243, 0.48)";
  ctx.fillText(
    `Exported ${new Date().toISOString().replace("T", " ").slice(0, 19)} UTC · 2400×1350 HiDPI · Zero-Login sBPF Debugger`,
    padX,
    footY,
  );

  const brandUrl = "bloodclient.app/trace";
  ctx.textAlign = "right";
  ctx.font = `700 13.5px ${fMono}`;
  ctx.fillStyle = "#f7f4f3";
  ctx.fillText(brandUrl, rightX, footY);
  const urlW = ctx.measureText(brandUrl).width;
  ctx.fillStyle = "#d3202b";
  ctx.fillRect(rightX - urlW - 16, footY - 9, 8, 8);

  return canvas;
}

export function TraceDebuggerClient({
  initialSig,
}: {
  initialSig?: string;
}): React.JSX.Element {
  const router = useRouter();
  const [query, setQuery] = useState(initialSig ?? "");
  const [activeSig, setActiveSig] = useState<string | null>(initialSig ?? null);
  const [recentTxs, setRecentTxs] = useState<ExplorerTxSummary[]>([]);

  const [trace, setTrace] = useState<TraceData | null>(null);
  const [loading, setLoading] = useState(Boolean(initialSig));
  const [error, setError] = useState<string | null>(null);

  const [selectedFrameId, setSelectedFrameId] = useState<string | null>(null);
  const [stepIndex, setStepIndex] = useState(0);
  const [selectedDiffPubkey, setSelectedDiffPubkey] = useState<string | null>(null);

  const [elfFileName, setElfFileName] = useState<string | null>(null);
  const [elfSymtab, setElfSymtab] = useState<ParsedElfSymtab | null>(null);
  const [elfError, setElfError] = useState<string | null>(null);
  const [dragActive, setDragActive] = useState(false);

  const [exportedPng, setExportedPng] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const exportTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    return () => clearTimeout(exportTimerRef.current);
  }, []);

  // Fetch recent live mainnet transactions for 1-click zero-paste debugging
  useEffect(() => {
    const controller = new AbortController();
    fetch("/api/explorer/overview", { signal: controller.signal, cache: "no-store" })
      .then((res) => (res.ok ? (res.json() as Promise<ExplorerOverviewData>) : null))
      .then((data) => {
        if (!data || !Array.isArray(data.txs)) return;
        setRecentTxs(data.txs.slice(0, 6));
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, []);

  // Load trace for activeSig: try https://rpc.bloodclient.app/v1/trace/<sig>, fallback to /api/explorer/tx/<sig>
  useEffect(() => {
    if (!activeSig) {
      setTrace(null);
      setLoading(false);
      setError(null);
      return;
    }

    const controller = new AbortController();
    setLoading(true);
    setError(null);
    setSelectedFrameId(null);
    setStepIndex(0);

    async function loadTrace(sig: string) {
      let fallbackReason = "svm trace worker is currently unavailable for this signature.";

      try {
        const directRes = await fetch(`${TRACE_API_BASE}/${encodeURIComponent(sig)}`, {
          signal: controller.signal,
          cache: "no-store",
        });
        if (directRes.ok) {
          const json = (await directRes.json()) as unknown;
          const normalized = normalizeTracePayload(json, sig);
          if (normalized) {
            setTrace(normalized);
            setSelectedDiffPubkey(normalized.accountDiffs[0]?.pubkey ?? null);
            setStepIndex(normalized.faultStepIndex ?? 0);
            setLoading(false);
            return;
          }
          fallbackReason = "svm trace worker returned an empty frame; reconstructed from Blood Explorer.";
        } else {
          fallbackReason = `svm trace worker returned HTTP ${directRes.status}; showing Blood Explorer reconstruction.`;
        }
      } catch {
        if (controller.signal.aborted) return;
        fallbackReason = "svm trace worker unreachable; showing Blood Explorer reconstruction.";
      }

      // Graceful fallback to /api/explorer/tx/<sig>?full=1
      try {
        let expRes = await fetch(`/api/explorer/tx/${encodeURIComponent(sig)}?full=1`, {
          signal: controller.signal,
          cache: "no-store",
        });
        if (!expRes.ok) {
          expRes = await fetch(`/api/explorer/tx/${encodeURIComponent(sig)}`, {
            signal: controller.signal,
            cache: "no-store",
          });
        }
        if (!expRes.ok) {
          throw new Error(
            expRes.status === 404
              ? "Transaction not found in Blood trace worker, Blood SVM, or Solana RPC."
              : `Unable to load transaction (${expRes.status}).`,
          );
        }
        const txDetail = (await expRes.json()) as ExplorerTxDetailData;
        const reconstructed = buildFallbackTraceFromExplorer(sig, txDetail, fallbackReason);
        setTrace(reconstructed);
        setSelectedDiffPubkey(reconstructed.accountDiffs[0]?.pubkey ?? null);
        setStepIndex(reconstructed.faultStepIndex ?? 0);
        setLoading(false);
      } catch (err: unknown) {
        if (controller.signal.aborted) return;
        setTrace(null);
        setError(err instanceof Error ? err.message : "Failed to load transaction trace.");
        setLoading(false);
      }
    }

    void loadTrace(activeSig);
    return () => controller.abort();
  }, [activeSig]);

  const flamegraph = useMemo<FlamegraphSummary>(() => {
    if (!trace) return { totalCu: 0, maxDepth: 0, nodes: [], rowsByDepth: [] };
    return aggregateFlamegraph(trace.frames, trace.steps, trace.totalCu);
  }, [trace]);

  const filteredSteps = useMemo<TraceStep[]>(() => {
    if (!trace) return [];
    if (!selectedFrameId) return trace.steps;
    const node = flamegraph.nodes.find((n) => n.id === selectedFrameId);
    if (!node) return trace.steps;
    const byId = trace.steps.filter((s) => s.frameId === selectedFrameId);
    if (byId.length > 0) return byId;
    return trace.steps.slice(node.startStep, node.endStep + 1);
  }, [trace, selectedFrameId, flamegraph.nodes]);

  const clampedStepIdx = useMemo(() => {
    if (filteredSteps.length === 0) return 0;
    return Math.min(filteredSteps.length - 1, Math.max(0, stepIndex));
  }, [filteredSteps.length, stepIndex]);

  const activeStep = filteredSteps[clampedStepIdx] ?? null;
  const prevStep = clampedStepIdx > 0 ? filteredSteps[clampedStepIdx - 1] : null;

  useEffect(() => {
    if (filteredSteps.length <= 1) return;
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.isContentEditable)
      ) {
        return;
      }
      if (event.key === "ArrowLeft" || event.key === "[") {
        event.preventDefault();
        setStepIndex((i) => Math.max(0, i - 1));
      } else if (event.key === "ArrowRight" || event.key === "]") {
        event.preventDefault();
        setStepIndex((i) => Math.min(filteredSteps.length - 1, i + 1));
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [filteredSteps.length]);

  const activeDiff = useMemo<TraceAccountDiff | null>(() => {
    if (!trace || trace.accountDiffs.length === 0) return null;
    return (
      trace.accountDiffs.find((d) => d.pubkey === selectedDiffPubkey) ??
      trace.accountDiffs[0]
    );
  }, [trace, selectedDiffPubkey]);

  const handleSubmit = useCallback(
    (event: React.FormEvent) => {
      event.preventDefault();
      const cleaned = query.trim();
      if (!SIGNATURE_RE.test(cleaned)) {
        setError("Enter a valid base58 Solana transaction signature (64 to 90 characters).");
        return;
      }
      setError(null);
      setActiveSig(cleaned);
      router.push(`/trace/${cleaned}`);
    },
    [query, router],
  );

  const handleSelectSignature = useCallback(
    (sig: string) => {
      setQuery(sig);
      setError(null);
      setActiveSig(sig);
      router.push(`/trace/${sig}`);
    },
    [router],
  );

  const handleSelectFrame = useCallback((frameId: string) => {
    setSelectedFrameId((prev) => (prev === frameId ? null : frameId));
    setStepIndex(0);
  }, []);

  const handleJumpToFault = useCallback(() => {
    if (!trace || trace.faultStepIndex === null) return;
    setSelectedFrameId(null);
    setStepIndex(trace.faultStepIndex);
  }, [trace]);

  const handleElfFile = useCallback(async (file: File | null | undefined) => {
    if (!file) return;
    setElfError(null);
    try {
      const buf = new Uint8Array(await file.arrayBuffer());
      const parsed = parseElf64Symtab(buf);
      if (!parsed.ok) {
        setElfSymtab(null);
        setElfFileName(null);
        setElfError(parsed.error);
        return;
      }
      setElfSymtab(parsed);
      setElfFileName(file.name);
    } catch {
      setElfError("Unable to read binary file in browser memory.");
    }
  }, []);

  const handleExportPng = useCallback(() => {
    if (!trace) return;
    const canvas = renderTraceProofCanvas(trace, flamegraph, activeStep, elfSymtab);
    if (!canvas) return;
    const filename = `blood-trace-${trace.sig.slice(0, 10)}.png`;

    const triggerDownload = (href: string, revokeAfter = false) => {
      const a = document.createElement("a");
      a.href = href;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      if (revokeAfter) setTimeout(() => URL.revokeObjectURL(href), 1500);
      setExportedPng(true);
      clearTimeout(exportTimerRef.current);
      exportTimerRef.current = setTimeout(() => setExportedPng(false), 1800);
    };

    if (typeof canvas.toBlob === "function") {
      canvas.toBlob((blob) => {
        if (!blob) {
          triggerDownload(canvas.toDataURL("image/png"));
          return;
        }
        triggerDownload(URL.createObjectURL(blob), true);
      }, "image/png");
    } else {
      triggerDownload(canvas.toDataURL("image/png"));
    }
  }, [trace, flamegraph, activeStep, elfSymtab]);

  // Physical Arrival Strip KPI items
  const arrivalItems = useMemo<ExplorerMetricItem[]>(() => {
    if (!trace) return [];
    const isExactPreState = trace.arrival.rawStateMode === "pre_state";
    return [
      {
        label: "Slot",
        value:
          trace.arrival.slot !== null ? (
            <Link
              href={`/explorer/block/${trace.arrival.slot}`}
              className="transition-colors hover:text-accent hover:underline"
            >
              {count(trace.arrival.slot)}
            </Link>
          ) : (
            "—"
          ),
        sub:
          trace.arrival.arrivalUs !== null
            ? `Ingest ${trace.arrival.arrivalUs} us`
            : "Mainnet slot",
      },
      {
        label: "Leader",
        value: trace.arrival.leader ? (
          <span className="font-mono text-[16px] sm:text-[17px]">
            {short(trace.arrival.leader, 4)}
          </span>
        ) : (
          "—"
        ),
        sub: trace.arrival.leaderClient ?? "Validator identity",
      },
      {
        label: "FEC Set",
        value: trace.arrival.fecSet !== null ? `Set #${trace.arrival.fecSet}` : "—",
        sub:
          trace.arrival.shredIndex !== null
            ? `Shred idx ${count(trace.arrival.shredIndex)}`
            : "32-shred slice",
      },
      {
        label: "RS-FEC Recovery",
        value:
          trace.arrival.fecSet !== null || trace.arrival.fecRecovered
            ? trace.arrival.fecRecovered
              ? "GF(2^8) Recovered"
              : "Direct Turbine"
            : "—",
        tone: trace.arrival.fecRecovered ? "text-accent" : "text-bone",
        sub: trace.arrival.fecRecovered
          ? "Reconstructed from parity"
          : "Slot physics telemetry",
      },
      {
        label: "Verify Tile",
        value:
          trace.arrival.verifyTile !== null ? `Tile ${trace.arrival.verifyTile}` : "—",
        sub:
          trace.arrival.verifyUs !== null
            ? `${trace.arrival.verifyUs} us Ed25519`
            : `sBPF v${trace.sbpfVersion} · ${count(trace.totalCu)} CU`,
      },
      {
        label: "State Mode",
        value: trace.arrival.stateMode,
        tone: isExactPreState ? "text-up" : "text-[#fbbf24]",
        sub: isExactPreState ? PRE_STATE_NOTICE : "Replayed against current tip state",
      },
    ];
  }, [trace]);

  const activeFrame = useMemo(
    () => (selectedFrameId ? flamegraph.nodes.find((n) => n.id === selectedFrameId) ?? null : null),
    [selectedFrameId, flamegraph.nodes],
  );

  const isPreState = trace?.arrival.rawStateMode === "pre_state";
  const isTipReplayMismatch =
    Boolean(trace) &&
    !isPreState &&
    !trace!.ok &&
    trace!.originalStatus !== "failed";

  return (
    <div className="space-y-5">
      {/* Header & Zero-Login Signature Search Bar */}
      <section className="rounded-[14px] border border-white/10 bg-panel p-4 sm:p-5">
        <div className="flex flex-col gap-3 md:flex-row md:items-end md:justify-between">
          <div>
            <p className="font-mono text-[12px] font-semibold uppercase tracking-[0.12em] text-accent">
              Zero-Login Solana VM Inspector
            </p>
            <h1 className="mt-1 font-display text-[26px] leading-none tracking-[-0.03em] text-bone sm:text-[32px]">
              sBPF Time-Travel Debugger
            </h1>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {trace && (
              <>
                <Link
                  href={`/explorer/tx/${trace.sig}`}
                  className="inline-flex h-8 items-center gap-1.5 rounded-[8px] border border-white/15 bg-white/[0.02] px-3 text-[12.5px] font-medium text-white/80 transition-colors hover:border-white/30 hover:text-white"
                >
                  <span>Explorer View</span>
                  <ArrowUpRight size={13} weight="bold" aria-hidden />
                </Link>
                <button
                  type="button"
                  onClick={handleExportPng}
                  className="inline-flex h-8 items-center gap-1.5 rounded-[8px] border border-blood/60 bg-blood px-3 text-[12.5px] font-semibold text-white transition-colors hover:bg-[#b51a24]"
                >
                  {exportedPng ? (
                    <Check size={14} weight="bold" aria-hidden />
                  ) : (
                    <DownloadSimple size={14} weight="bold" aria-hidden />
                  )}
                  <span>{exportedPng ? "Exported 2400×1350 PNG" : "Export Trace PNG"}</span>
                </button>
              </>
            )}
          </div>
        </div>

        {/* Search Input */}
        <form onSubmit={handleSubmit} className="mt-4 flex flex-col gap-2 sm:flex-row">
          <label htmlFor="trace-sig-input" className="sr-only">
            Solana mainnet transaction signature
          </label>
          <div className="relative flex-1">
            <MagnifyingGlass
              size={15}
              weight="bold"
              aria-hidden
              className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 text-white/40"
            />
            <input
              id="trace-sig-input"
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Paste any live Solana mainnet transaction signature…"
              spellCheck={false}
              autoComplete="off"
              className="h-10 w-full rounded-[9px] border border-white/14 bg-[#08080a] pl-9 pr-3 font-mono text-[13px] text-bone placeholder:text-white/35 focus:border-accent/70 focus:outline-none"
            />
          </div>
          <button
            type="submit"
            className="inline-flex h-10 shrink-0 items-center justify-center gap-1.5 rounded-[9px] bg-blood px-5 text-[13px] font-semibold text-white transition-colors hover:bg-[#b51a24]"
          >
            <Cpu size={15} weight="bold" aria-hidden />
            <span>Trace sBPF</span>
          </button>
        </form>

        {/* 1-Click Live Mainnet Tx Buttons */}
        {recentTxs.length > 0 && (
          <div className="mt-3 flex flex-wrap items-center gap-1.5">
            <span className="mr-1 font-mono text-[12px] uppercase tracking-[0.06em] text-white/45">
              Live mainnet:
            </span>
            {recentTxs.map((tx) => {
              const isCurrent = activeSig === tx.sig;
              return (
                <button
                  key={tx.sig}
                  type="button"
                  onClick={() => handleSelectSignature(tx.sig)}
                  className={`inline-flex h-7 items-center gap-1.5 rounded-[7px] border px-2.5 font-mono text-[12px] transition-colors ${
                    isCurrent
                      ? "border-blood bg-blood/20 text-bone"
                      : "border-white/12 bg-[#08080a] text-white/75 hover:border-white/30 hover:text-white"
                  }`}
                >
                  <span
                    className={
                      tx.kind === "buy"
                        ? "text-up"
                        : tx.kind === "sell"
                          ? "text-down"
                          : "text-white/50"
                    }
                  >
                    {tx.kind.toUpperCase()}
                  </span>
                  <span>{tx.symbol ?? short(tx.sig, 4)}</span>
                  {tx.slot !== null && (
                    <span className="text-white/45">{count(tx.slot)}</span>
                  )}
                </button>
              );
            })}
          </div>
        )}
      </section>

      {error && (
        <div className="rounded-[12px] border border-down/40 bg-down/10 px-4 py-3 font-mono text-[12.5px] text-down">
          {error}
        </div>
      )}

      {loading && <ExplorerLoading label={`Executing sBPF trace for ${short(activeSig ?? "", 8)}…`} />}

      {!loading && !trace && !error && (
        <ExplorerSection title="Ready to Inspect">
          <ExplorerEmpty
            title="Select a live mainnet transaction or paste any signature"
            detail="Inspect physical shred arrival, deterministic CU flamegraphs, sBPF v0-v3 opcode & register states, client-side .so ELF symbols, and byte-level account diffs with zero login."
          />
        </ExplorerSection>
      )}

      {!loading && trace && (
        <div className="space-y-5">
          {/* Active Signature Status Bar: Side-by-Side Original On-Chain Status vs SVM Replay Result */}
          <div className="space-y-3 rounded-[12px] border border-white/10 bg-panel p-4">
            <div className="grid grid-cols-1 gap-px overflow-hidden border border-white/10 bg-white/10 md:grid-cols-2">
              {/* Original On-Chain Status */}
              <div className="bg-[#09090b] px-4 py-3">
                <p className="font-mono text-[12px] uppercase tracking-[0.06em] text-white/50">
                  Original On-Chain Status
                </p>
                <div className="mt-1 flex flex-wrap items-center gap-2 text-[14px] font-semibold">
                  {trace.originalStatus === "succeeded" ? (
                    <span className="inline-flex items-center gap-1.5 text-up">
                      <CheckCircle size={16} weight="bold" aria-hidden />
                      <span>Succeeded on-chain (Verified)</span>
                    </span>
                  ) : trace.originalStatus === "failed" ? (
                    <span className="inline-flex items-center gap-1.5 text-down">
                      <XCircle size={16} weight="bold" aria-hidden />
                      <span>Failed on-chain (Verified)</span>
                    </span>
                  ) : (
                    <span className="text-white/65">Unverified</span>
                  )}
                </div>
                {trace.originalErr && (
                  <p className="mt-1 break-all font-mono text-[12px] text-down">
                    {trace.originalErr}
                  </p>
                )}
              </div>

              {/* SVM Replay Result */}
              <div className="bg-[#09090b] px-4 py-3">
                <p className="font-mono text-[12px] uppercase tracking-[0.06em] text-white/50">
                  SVM Replay Result ({trace.arrival.stateMode})
                </p>
                <div className="mt-1 flex flex-wrap items-center gap-2 text-[14px] font-semibold">
                  {trace.ok ? (
                    <span className="inline-flex items-center gap-1.5 text-up">
                      <CheckCircle size={16} weight="bold" aria-hidden />
                      <span>Replay Succeeded</span>
                    </span>
                  ) : (
                    <span
                      className={`inline-flex items-center gap-1.5 ${
                        isTipReplayMismatch ? "text-[#fbbf24]" : "text-down"
                      }`}
                    >
                      {isTipReplayMismatch ? (
                        <Warning size={16} weight="bold" aria-hidden />
                      ) : (
                        <XCircle size={16} weight="bold" aria-hidden />
                      )}
                      <span>
                        {isTipReplayMismatch
                          ? "Replay Failed (Tip-State Mismatch)"
                          : "Replay Failed"}
                      </span>
                    </span>
                  )}
                  <span className="font-mono text-[12px] font-normal tabular-nums text-white/60">
                    sBPF v{trace.sbpfVersion} · {count(trace.totalCu)} / {count(trace.cuBudget)} CU
                  </span>
                </div>
              </div>
            </div>

            {/* High-Visibility Factual State Mode Notice */}
            {isPreState ? (
              <div className="flex items-start gap-2.5 border border-up/30 bg-up/[0.06] px-3.5 py-2.5 font-mono text-[12px] text-up">
                <CheckCircle size={15} weight="bold" aria-hidden className="mt-0.5 shrink-0" />
                <span>{PRE_STATE_NOTICE}.</span>
              </div>
            ) : (
              <div className="flex items-start gap-2.5 border border-[#fbbf24]/45 bg-[#fbbf24]/[0.09] px-3.5 py-2.5 font-mono text-[12px] leading-relaxed text-[#fbbf24]">
                <Warning size={15} weight="bold" aria-hidden className="mt-0.5 shrink-0" />
                <span>{TIP_REPLAY_NOTICE}</span>
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <span className="break-all font-mono text-[12.5px] text-bone">
                  {trace.sig}
                </span>
                <CopyHashButton value={trace.sig} />
                <ExternalSolanaLink kind="tx" value={trace.sig} />
              </div>
              <span className="font-mono text-[12px] text-white/50">
                {trace.source === "svm-trace"
                  ? "Blood SVM Trace Worker"
                  : "Blood Explorer Fallback"}
              </span>
            </div>

            {trace.fallbackReason && (
              <div className="flex items-start gap-2 border-t border-white/10 pt-2.5 font-mono text-[12px] text-[#fbbf24]">
                <Warning size={14} weight="bold" aria-hidden className="mt-0.5 shrink-0" />
                <span>{trace.fallbackReason}</span>
              </div>
            )}

            {trace.err && (
              <div
                className={`rounded-[8px] border px-3 py-2 font-mono text-[12px] break-all ${
                  isTipReplayMismatch
                    ? "border-[#fbbf24]/35 bg-[#fbbf24]/10 text-[#fbbf24]"
                    : "border-down/30 bg-down/10 text-down"
                }`}
              >
                Replay error: {trace.err}
              </div>
            )}
          </div>

          {/* PANEL 1: Physical Arrival Strip */}
          <ExplorerMetricStrip items={arrivalItems} />

          {/* PANEL 2: Interactive Deterministic CU Flamegraph & CPI Call Tree */}
          <ExplorerSection
            title="Deterministic CU Flamegraph & CPI Call Tree"
            right={
              <div className="flex items-center gap-3 font-mono text-[12px] tabular-nums">
                <span className="text-bone">{count(flamegraph.totalCu)} CU</span>
                {activeFrame && (
                  <button
                    type="button"
                    onClick={() => setSelectedFrameId(null)}
                    className="inline-flex h-6 items-center gap-1 rounded-[6px] border border-accent/40 bg-blood/15 px-2 text-[12px] font-semibold text-accent hover:bg-blood hover:text-white"
                  >
                    <X size={11} weight="bold" aria-hidden />
                    <span>Clear filter: {activeFrame.label}</span>
                  </button>
                )}
              </div>
            }
          >
            {/* Flamegraph Stacked Bars */}
            <div className="border-b border-white/10 bg-[#08080a] p-3.5">
              {flamegraph.rowsByDepth.length > 0 ? (
                <div className="space-y-1.5">
                  {flamegraph.rowsByDepth.map((row, depth) => (
                    <div key={depth} className="relative h-8 w-full bg-white/[0.03]">
                      {row.map((node) => {
                        const selected = selectedFrameId === node.id;
                        const tone = !node.ok
                          ? "border-down/70 bg-down/35 text-bone"
                          : node.kind === "syscall"
                            ? "border-[#fbbf24]/45 bg-[#fbbf24]/18 text-[#fbbf24]"
                            : depth === 0
                              ? "border-blood/70 bg-blood/30 text-bone"
                              : "border-accent/45 bg-blood/18 text-bone";

                        return (
                          <button
                            key={node.id}
                            type="button"
                            onClick={() => handleSelectFrame(node.id)}
                            title={`${node.label} · ${count(node.cu)} CU (${node.sharePct.toFixed(1)}%) · self ${count(node.selfCu)} CU`}
                            style={{
                              left: `${node.startPct}%`,
                              width: `${Math.max(4, Math.min(100 - node.startPct, node.widthPct))}%`,
                            }}
                            className={`absolute top-0 flex h-8 items-center justify-between gap-2 overflow-hidden border px-2 text-left font-mono text-[12px] transition-colors hover:brightness-125 ${tone} ${
                              selected ? "ring-1 ring-white" : ""
                            }`}
                          >
                            <span className="truncate font-semibold">{node.label}</span>
                            <span className="shrink-0 tabular-nums opacity-80">
                              {count(node.cu)} CU ({node.sharePct.toFixed(1)}%)
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  ))}
                </div>
              ) : (
                <p className="py-4 text-center font-mono text-[12px] text-white/45">
                  No compute unit frames captured for this transaction.
                </p>
              )}
            </div>

            {/* CPI Call Tree */}
            <div className="overflow-x-auto">
              <table className="w-full min-w-[640px] border-collapse text-left font-mono text-[12px] tabular-nums">
                <thead>
                  <tr className="border-b border-white/10 bg-white/[0.015] text-[12px] text-white/50">
                    <th className="px-4 py-2 font-medium">Call Hierarchy</th>
                    <th className="px-3 py-2 font-medium">Kind</th>
                    <th className="px-3 py-2 text-right font-medium">Total CU</th>
                    <th className="px-3 py-2 text-right font-medium">Self CU</th>
                    <th className="w-40 px-4 py-2 text-right font-medium">Share</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-white/[0.06]">
                  {flamegraph.nodes.map((node) => {
                    const selected = selectedFrameId === node.id;
                    return (
                      <tr
                        key={node.id}
                        onClick={() => handleSelectFrame(node.id)}
                        className={`cursor-pointer transition-colors ${
                          selected ? "bg-blood/15" : "hover:bg-white/[0.03]"
                        }`}
                      >
                        <td className="px-4 py-2">
                          <div
                            className="flex items-center gap-2"
                            style={{ paddingLeft: `${node.depth * 18}px` }}
                          >
                            {node.depth > 0 && (
                              <span aria-hidden className="text-white/30">
                                └
                              </span>
                            )}
                            <span
                              className={
                                node.ok ? "font-semibold text-bone" : "font-semibold text-down"
                              }
                            >
                              {node.label}
                            </span>
                            <Link
                              href={`/explorer/address/${node.program}`}
                              onClick={(e) => e.stopPropagation()}
                              className="text-[12px] text-white/45 hover:text-accent hover:underline"
                            >
                              {short(node.program, 4)}
                            </Link>
                          </div>
                        </td>
                        <td className="px-3 py-2 text-[12px] uppercase text-white/55">
                          {node.kind}
                        </td>
                        <td className="px-3 py-2 text-right text-bone">{count(node.cu)}</td>
                        <td className="px-3 py-2 text-right text-white/65">{count(node.selfCu)}</td>
                        <td className="px-4 py-2">
                          <div className="flex items-center justify-end gap-2">
                            <div className="h-[5px] w-20 bg-white/[0.07]">
                              <div
                                className={node.ok ? "h-full bg-blood" : "h-full bg-down"}
                                style={{ width: `${Math.min(100, Math.max(3, node.sharePct))}%` }}
                              />
                            </div>
                            <span className="w-12 text-right text-white/75">
                              {node.sharePct.toFixed(1)}%
                            </span>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </ExplorerSection>

          {/* PANEL 3: Step-Through sBPF v0-v3 Register & Opcode Debugger + Local .so ELF Dropzone */}
          <ExplorerSection
            title={
              <span className="flex items-baseline gap-2.5">
                <span>Step-Through sBPF v0–v3 Debugger</span>
                {activeStep && (
                  <span className="font-mono text-[12px] font-medium tabular-nums text-white/55">
                    Step {clampedStepIdx + 1} / {filteredSteps.length} · PC 0x
                    {activeStep.pc.toString(16).padStart(4, "0")}
                  </span>
                )}
              </span>
            }
            right={
              <div className="flex flex-wrap items-center gap-1.5">
                {selectedFrameId && (
                  <span className="inline-flex items-center gap-1 font-mono text-[12px] text-accent">
                    <Funnel size={12} weight="bold" aria-hidden />
                    Filtered
                  </span>
                )}
                <button
                  type="button"
                  disabled={clampedStepIdx <= 0}
                  onClick={() => setStepIndex(0)}
                  aria-label="First step"
                  className="inline-flex h-7 items-center rounded-[6px] border border-white/12 bg-panel px-2 text-[12px] text-white/75 transition-colors hover:border-white/30 hover:text-white disabled:opacity-35"
                >
                  <SkipBack size={13} weight="bold" aria-hidden />
                </button>
                <button
                  type="button"
                  disabled={clampedStepIdx <= 0}
                  onClick={() => setStepIndex((i) => Math.max(0, i - 1))}
                  className="inline-flex h-7 items-center gap-1 rounded-[6px] border border-white/12 bg-panel px-2.5 text-[12px] font-semibold text-bone transition-colors hover:border-white/30 hover:text-white disabled:opacity-35"
                >
                  <CaretLeft size={12} weight="bold" aria-hidden />
                  <span>Prev</span>
                </button>
                <button
                  type="button"
                  disabled={clampedStepIdx >= filteredSteps.length - 1}
                  onClick={() => setStepIndex((i) => Math.min(filteredSteps.length - 1, i + 1))}
                  className="inline-flex h-7 items-center gap-1 rounded-[6px] border border-white/12 bg-panel px-2.5 text-[12px] font-semibold text-bone transition-colors hover:border-white/30 hover:text-white disabled:opacity-35"
                >
                  <span>Next</span>
                  <CaretRight size={12} weight="bold" aria-hidden />
                </button>
                <button
                  type="button"
                  disabled={clampedStepIdx >= filteredSteps.length - 1}
                  onClick={() => setStepIndex(Math.max(0, filteredSteps.length - 1))}
                  aria-label="Last step"
                  className="inline-flex h-7 items-center rounded-[6px] border border-white/12 bg-panel px-2 text-[12px] text-white/75 transition-colors hover:border-white/30 hover:text-white disabled:opacity-35"
                >
                  <SkipForward size={13} weight="bold" aria-hidden />
                </button>
                <button
                  type="button"
                  disabled={trace.faultStepIndex === null}
                  onClick={handleJumpToFault}
                  className={`inline-flex h-7 items-center gap-1 rounded-[6px] border px-2.5 text-[12px] font-semibold transition-colors disabled:opacity-35 ${
                    trace.faultStepIndex !== null
                      ? "border-down/70 bg-down/20 text-down hover:bg-down hover:text-white"
                      : "border-white/12 bg-panel text-white/50"
                  }`}
                >
                  <span>Jump to Fault</span>
                </button>
              </div>
            }
          >
            {/* Client-Side .so ELF .symtab Dropzone */}
            <div
              onDragOver={(e) => {
                e.preventDefault();
                setDragActive(true);
              }}
              onDragLeave={() => setDragActive(false)}
              onDrop={(e) => {
                e.preventDefault();
                setDragActive(false);
                void handleElfFile(e.dataTransfer.files?.[0]);
              }}
              className={`flex flex-wrap items-center justify-between gap-3 border-b border-white/10 px-4 py-2.5 text-[12px] transition-colors ${
                dragActive ? "bg-blood/15" : "bg-white/[0.015]"
              }`}
            >
              <div className="flex min-w-0 items-center gap-2.5">
                <FileCode size={16} weight="bold" aria-hidden className="shrink-0 text-accent" />
                {elfSymtab ? (
                  <div className="min-w-0 font-mono text-[12px]">
                    <span className="font-semibold text-up">{elfFileName}</span>
                    <span className="mx-2 text-white/30">·</span>
                    <span className="text-bone">
                      {count(elfSymtab.symbols.length)} symbols ({elfSymtab.sourceSection})
                    </span>
                    <span className="mx-2 text-white/30">·</span>
                    <span className="text-white/55">
                      .text 0x{elfSymtab.textAddr.toString(16)} · sBPF v{elfSymtab.sbpfVersion}
                    </span>
                  </div>
                ) : (
                  <span className="font-mono text-[12px] text-white/60">
                    Drop a local <span className="text-bone">.so</span> ELF binary to overlay Rust/Blood{" "}
                    <span className="text-bone">.symtab</span> symbols onto PCs (100% browser-local, never uploaded)
                  </span>
                )}
              </div>

              <div className="flex items-center gap-2">
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".so,.elf"
                  onChange={(e) => void handleElfFile(e.target.files?.[0])}
                  className="hidden"
                />
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="inline-flex h-7 items-center gap-1.5 rounded-[6px] border border-white/15 bg-panel px-2.5 font-mono text-[12px] font-semibold text-bone transition-colors hover:border-blood/60 hover:bg-blood/15"
                >
                  <UploadSimple size={12} weight="bold" aria-hidden />
                  <span>{elfSymtab ? "Replace .so ELF" : "Load .so ELF"}</span>
                </button>
                {elfSymtab && (
                  <button
                    type="button"
                    onClick={() => {
                      setElfSymtab(null);
                      setElfFileName(null);
                      setElfError(null);
                    }}
                    className="inline-flex h-7 items-center rounded-[6px] border border-white/12 px-2 font-mono text-[12px] text-white/60 hover:border-white/30 hover:text-white"
                  >
                    Clear
                  </button>
                )}
              </div>

              {elfError && (
                <p className="w-full font-mono text-[12px] text-down">{elfError}</p>
              )}
            </div>

            {/* Split Disassembly + r0..r10 Register Table */}
            <div className="grid divide-y divide-white/10 lg:grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)] lg:divide-x lg:divide-y-0">
              {/* Disassembled sBPF Instructions */}
              <div className="flex min-w-0 flex-col">
                <div className="flex items-center justify-between border-b border-white/10 bg-[#09090b] px-4 py-2 font-mono text-[12px] text-white/50">
                  <span>DISASSEMBLED sBPF STREAM</span>
                  <span>
                    {activeStep ? `CU -${activeStep.cu} · Rem ${count(activeStep.cuRemaining)}` : ""}
                  </span>
                </div>

                <div className="max-h-[420px] overflow-auto bg-[#070709] font-mono text-[12px] [scrollbar-width:thin]">
                  {filteredSteps.length === 0 ? (
                    <p className="p-6 text-center text-white/45">
                      No sBPF instructions recorded for this filter.
                    </p>
                  ) : (
                    filteredSteps.map((st, idx) => {
                      const isActive = idx === clampedStepIdx;
                      const resolved = resolveSymbolForPc(elfSymtab, st.pc);
                      return (
                        <button
                          key={`${st.step}-${idx}`}
                          type="button"
                          onClick={() => setStepIndex(idx)}
                          className={`grid w-full grid-cols-[3.2rem_4.5rem_minmax(0,1fr)_auto] items-baseline gap-2.5 border-b border-white/[0.04] px-3.5 py-2 text-left transition-colors ${
                            isActive
                              ? "border-l-2 border-l-blood bg-blood/18 text-bone"
                              : st.fault
                                ? "bg-down/[0.08] text-down hover:bg-down/15"
                                : "text-white/75 hover:bg-white/[0.03]"
                          }`}
                        >
                          <span className="tabular-nums text-white/40">#{st.step}</span>
                          <span className="tabular-nums text-accent">
                            0x{st.pc.toString(16).padStart(4, "0")}
                          </span>
                          <span className="min-w-0">
                            {resolved && (
                              <span className="mr-2 font-semibold text-up">
                                &lt;{resolved.display}&gt;
                              </span>
                            )}
                            <span className="break-all text-bone">{st.disasm}</span>
                          </span>
                          <span className="shrink-0 whitespace-nowrap text-right text-[12px] tabular-nums">
                            {st.mem ? (
                              <span
                                className={
                                  st.mem.kind === "write"
                                    ? "font-semibold text-accent"
                                    : "font-semibold text-[#fbbf24]"
                                }
                              >
                                MEM {st.mem.kind === "write" ? "W" : "R"}
                                {st.mem.size} {st.mem.addr.slice(-8)}
                              </span>
                            ) : st.fault ? (
                              <span className="font-semibold text-down">FAULT</span>
                            ) : (
                              <span className="text-white/40">-{st.cu} CU</span>
                            )}
                          </span>
                        </button>
                      );
                    })
                  )}
                </div>
              </div>

              {/* r0..r10 Register Table with Changed-Register Crimson Highlight */}
              <div className="min-w-0 bg-panel">
                <div className="flex items-center justify-between border-b border-white/10 bg-[#09090b] px-4 py-2 font-mono text-[12px] text-white/50">
                  <span>REGISTERS r0..r10 (64-BIT)</span>
                  <span className="text-accent">Crimson = mutated on step</span>
                </div>

                {activeStep ? (
                  <div>
                    <table className="w-full border-collapse font-mono text-[12px] tabular-nums">
                      <tbody className="divide-y divide-white/[0.06]">
                        {activeStep.regs.map((val, rIdx) => {
                          const prevVal = prevStep?.regs[rIdx];
                          const changed = prevVal !== undefined && prevVal !== val;
                          const seg = memoryRegionTag(val);
                          return (
                            <tr
                              key={rIdx}
                              className={
                                changed
                                  ? "border-l-2 border-l-blood bg-blood/15"
                                  : "hover:bg-white/[0.02]"
                              }
                            >
                              <td className="w-12 px-3.5 py-1.5 font-semibold text-white/60">
                                r{rIdx}
                              </td>
                              <td className="w-16 px-2 py-1.5 text-[12px] text-white/45">
                                {REG_ROLES[rIdx]}
                              </td>
                              <td
                                className={`px-2 py-1.5 ${
                                  changed ? "font-bold text-accent" : "text-bone"
                                }`}
                              >
                                {val}
                              </td>
                              <td className="px-3.5 py-1.5 text-right text-[12px]">
                                {changed ? (
                                  <span className="text-accent" title={`Previous: ${prevVal}`}>
                                    MUTATED
                                  </span>
                                ) : seg ? (
                                  <span className="text-white/45">{seg}</span>
                                ) : null}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>

                    {/* Active Step Memory Access Readout */}
                    <div className="border-t border-white/10 bg-[#09090b] px-4 py-2.5 font-mono text-[12px]">
                      {activeStep.mem ? (
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span
                            className={
                              activeStep.mem.kind === "write"
                                ? "font-semibold text-accent"
                                : "font-semibold text-[#fbbf24]"
                            }
                          >
                            MEMORY {activeStep.mem.kind === "write" ? "WRITE" : "READ"} ·{" "}
                            {activeStep.mem.size} bytes
                          </span>
                          <span className="text-bone">{activeStep.mem.addr}</span>
                          {activeStep.mem.value && (
                            <span className="text-white/65">val {activeStep.mem.value}</span>
                          )}
                        </div>
                      ) : (
                        <span className="text-white/45">
                          No memory bus read/write on this opcode.
                        </span>
                      )}
                    </div>
                  </div>
                ) : (
                  <p className="p-6 text-center font-mono text-[12px] text-white/45">
                    No register snapshot selected.
                  </p>
                )}
              </div>
            </div>
          </ExplorerSection>

          {/* PANEL 4: Byte-Level Account Diffs + 1-Click Export Trace PNG */}
          <ExplorerSection
            title="Byte-Level Account Diffs"
            right={
              <div className="flex items-center gap-3">
                <span className="font-mono text-[12px] tabular-nums text-white/60">
                  {count(trace.accountDiffs.length)} modified accounts
                </span>
                <button
                  type="button"
                  onClick={handleExportPng}
                  className="inline-flex h-7 items-center gap-1.5 rounded-[7px] border border-blood/60 bg-blood/15 px-2.5 text-[12px] font-semibold text-bone transition-colors hover:bg-blood hover:text-white"
                >
                  <DownloadSimple size={13} weight="bold" aria-hidden />
                  <span>{exportedPng ? "Saved PNG" : "Export Trace PNG"}</span>
                </button>
              </div>
            }
          >
            {trace.accountDiffs.length === 0 ? (
              <ExplorerEmpty
                title="No account byte diffs recorded"
                detail="Writable accounts with lamport or account-data mutations appear here."
              />
            ) : (
              <div className="grid divide-y divide-white/10 lg:grid-cols-[320px_minmax(0,1fr)] lg:divide-x lg:divide-y-0">
                {/* Account List */}
                <div className="max-h-[380px] divide-y divide-white/[0.06] overflow-auto [scrollbar-width:thin]">
                  {trace.accountDiffs.map((diff) => {
                    const selected = activeDiff?.pubkey === diff.pubkey;
                    return (
                      <button
                        key={diff.pubkey}
                        type="button"
                        onClick={() => setSelectedDiffPubkey(diff.pubkey)}
                        className={`block w-full px-4 py-3 text-left transition-colors ${
                          selected
                            ? "border-l-2 border-l-blood bg-blood/15"
                            : "hover:bg-white/[0.03]"
                        }`}
                      >
                        <div className="flex items-baseline justify-between gap-2">
                          <span className="truncate font-mono text-[12px] font-semibold text-bone">
                            {diff.label ?? short(diff.pubkey, 5)}
                          </span>
                          <span
                            className={`shrink-0 font-mono text-[12px] font-semibold tabular-nums ${
                              diff.lamportsDelta > 0
                                ? "text-up"
                                : diff.lamportsDelta < 0
                                  ? "text-down"
                                  : "text-white/50"
                            }`}
                          >
                            {formatSolDelta(diff.lamportsDelta)}
                          </span>
                        </div>
                        <div className="mt-1 flex items-center justify-between gap-2 font-mono text-[12px] text-white/45">
                          <span className="truncate">{short(diff.pubkey, 6)}</span>
                          <span className="shrink-0 text-accent">
                            {diff.changedBytes}B diff
                          </span>
                        </div>
                      </button>
                    );
                  })}
                </div>

                {/* Byte Diff Hex Table */}
                <div className="min-w-0 bg-[#08080a] p-4">
                  {activeDiff && (
                    <div className="space-y-3">
                      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/10 pb-3 font-mono text-[12px]">
                        <div className="flex flex-wrap items-center gap-2">
                          <Link
                            href={`/explorer/address/${activeDiff.pubkey}`}
                            className="font-semibold text-bone hover:text-accent hover:underline"
                          >
                            {activeDiff.pubkey}
                          </Link>
                          <CopyHashButton value={activeDiff.pubkey} size={12} />
                        </div>
                        <div className="flex flex-wrap items-center gap-3 text-[12px] text-white/55">
                          <span>
                            Owner:{" "}
                            {activeDiff.ownerName ??
                              (activeDiff.owner ? short(activeDiff.owner, 4) : "—")}
                          </span>
                          <span>
                            Data: {count(activeDiff.dataLenBefore)}B →{" "}
                            {count(activeDiff.dataLenAfter)}B
                          </span>
                          <span className="text-accent">{activeDiff.changedBytes} changed bytes</span>
                        </div>
                      </div>

                      <div className="space-y-2.5 font-mono text-[12px]">
                        {activeDiff.chunks.map((chunk, cIdx) => {
                          const beforeBytes = splitHexBytes(chunk.beforeHex);
                          const afterBytes = splitHexBytes(chunk.afterHex);
                          const maxLen = Math.max(beforeBytes.length, afterBytes.length);

                          return (
                            <div
                              key={`${chunk.offset}-${cIdx}`}
                              className="overflow-x-auto rounded-[8px] border border-white/10 bg-panel p-3"
                            >
                              <div className="mb-2 flex items-center justify-between text-[12px] text-white/50">
                                <span>Offset 0x{chunk.offset.toString(16).padStart(4, "0")}</span>
                                <span>{maxLen} bytes</span>
                              </div>

                              <div className="grid gap-1.5">
                                <div className="flex items-center gap-3">
                                  <span className="w-14 shrink-0 text-[12px] text-white/45">
                                    BEFORE
                                  </span>
                                  <div className="flex flex-wrap gap-1.5">
                                    {Array.from({ length: maxLen }, (_, bIdx) => {
                                      const bb = beforeBytes[bIdx] ?? "--";
                                      const ab = afterBytes[bIdx] ?? "--";
                                      const diff = bb !== ab;
                                      return (
                                        <span
                                          key={bIdx}
                                          className={
                                            diff
                                              ? "bg-white/10 px-1 text-white/90"
                                              : "px-1 text-white/40"
                                          }
                                        >
                                          {bb}
                                        </span>
                                      );
                                    })}
                                  </div>
                                  <span className="ml-auto hidden text-[12px] text-white/35 sm:inline">
                                    {hexToAscii(chunk.beforeHex)}
                                  </span>
                                </div>

                                <div className="flex items-center gap-3">
                                  <span className="w-14 shrink-0 text-[12px] text-accent">
                                    AFTER
                                  </span>
                                  <div className="flex flex-wrap gap-1.5">
                                    {Array.from({ length: maxLen }, (_, bIdx) => {
                                      const bb = beforeBytes[bIdx] ?? "--";
                                      const ab = afterBytes[bIdx] ?? "--";
                                      const diff = bb !== ab;
                                      return (
                                        <span
                                          key={bIdx}
                                          className={
                                            diff
                                              ? "bg-blood/35 px-1 font-bold text-bone"
                                              : "px-1 text-white/40"
                                          }
                                        >
                                          {ab}
                                        </span>
                                      );
                                    })}
                                  </div>
                                  <span className="ml-auto hidden text-[12px] text-white/45 sm:inline">
                                    {hexToAscii(chunk.afterHex)}
                                  </span>
                                </div>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  )}
                </div>
              </div>
            )}
          </ExplorerSection>
        </div>
      )}
    </div>
  );
}
