"use client";

import {
  ArrowCounterClockwise,
  Bug,
  Check,
  Cpu,
  DownloadSimple,
  Play,
  ShieldCheck,
  TerminalWindow,
  Warning,
} from "@phosphor-icons/react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Banner } from "@/components/Banner";
import {
  CopyHashButton,
  ExplorerMetricStrip,
  ExplorerSection,
} from "@/components/explorer/ExplorerParts";
import {
  annotateSbpfDisassembly,
  countSbpfInstructions,
  STUDIO_PRESETS,
  type StudioAccountDelta,
  type StudioDiagnostic,
  type StudioElfSection,
  type StudioPreset,
  type StudioSyscallRef,
} from "@/components/studio/presets";

const OFFLINE_COMPILER_NOTICE =
  "Live compiler offline — showing pre-compiled preset artifacts only; custom source edits require live sandboxed backend";

type StudioExecutionMode =
  | "preset_preview"
  | "live_sandboxed"
  | "live_unsandboxed_dev"
  | "sandbox_unavailable";

function parseStudioMode(
  raw: unknown,
  compilerConnected: boolean,
  sandboxed: boolean,
): StudioExecutionMode {
  if (raw === "live_sandboxed") return "live_sandboxed";
  if (raw === "live_unsandboxed_dev") return "live_unsandboxed_dev";
  if (raw === "sandbox_unavailable") return "sandbox_unavailable";
  if (raw === "preset_preview") return "preset_preview";
  if (compilerConnected) return sandboxed ? "live_sandboxed" : "live_unsandboxed_dev";
  return "preset_preview";
}

/**
 * 24x22 large-pixel Blood Studio sBPF compiler blade artwork in Blood Client's 14-ink palette.
 * Obsidian LLVM/sBPF register matrix framing a crimson compile-time verification core.
 */
const STUDIO_HERO_ART = `
........................
..cccccccccccccccccccc..
..c111111111111111111c..
..c18881111dd11118881c..
..c1811111daad1111181c..
..c181111da11ad111181c..
..c18111da1991ad11181c..
..c11111da1991ad11111c..
..cbbbbbbbbbbbbbbbbbbc..
..c111111111111111111c..
..c1d9111777777111a81c..
..c111111111111111111c..
..c18a111999999111d91c..
..c111111111111111111c..
..bbbbbbbbbbbbbbbbbbbb..
.......c68999986c.......
......c68a1dd1a86c......
.....c68a11dd11a86c.....
......cc88199188cc......
........c788887c........
..........7777..........
........................`;

interface CompileViewState {
  ok: boolean;
  elapsedMs: number;
  cacheHit: boolean;
  mode: StudioExecutionMode;
  sandboxed: boolean;
  compilerConnected: boolean;
  llvmIr: string;
  globalsCount: number;
  tlsCount: number;
  functionCount: number;
  irLines: number;
  annotatedDisassembly: string;
  syscallsUsed: StudioSyscallRef[];
  elfSections: StudioElfSection[];
  elfSizeBytes: number;
  textSizeBytes: number;
  rodataSizeBytes: number;
  rentExemptLamports: number;
  rentExemptSol: number;
  soBase64: string;
}

interface CheckViewState {
  ok: boolean;
  elapsedMs: number;
  mode: StudioExecutionMode;
  sandboxed: boolean;
  compilerConnected: boolean;
  diagnostics: StudioDiagnostic[];
  offlineNotice: string | null;
}

interface RunViewState {
  ok: boolean;
  elapsedMs: number;
  mode: StudioExecutionMode;
  sandboxed: boolean;
  compilerConnected: boolean;
  computeUnits: number;
  computeBudget: number;
  returnCode: number;
  outcome: string;
  logs: string[];
  accountDelta: StudioAccountDelta[];
  error: string | null;
}

function initialCompileFromPreset(preset: StudioPreset): CompileViewState {
  const { annotated, syscalls } = annotateSbpfDisassembly(preset.preverified.disassembly);
  return {
    ok: true,
    elapsedMs: preset.preverified.compileMs,
    cacheHit: true,
    mode: "preset_preview",
    sandboxed: false,
    compilerConnected: false,
    llvmIr: preset.preverified.llvmIr,
    globalsCount: preset.preverified.irStats.globalsCount,
    tlsCount: preset.preverified.irStats.tlsCount,
    functionCount: preset.preverified.irStats.functionCount,
    irLines: preset.preverified.irStats.irLines,
    annotatedDisassembly: annotated,
    syscallsUsed: syscalls,
    elfSections: preset.preverified.elfSections,
    elfSizeBytes: preset.preverified.elfSizeBytes,
    textSizeBytes: preset.preverified.textSizeBytes,
    rodataSizeBytes: preset.preverified.rodataSizeBytes,
    rentExemptLamports: preset.preverified.rentExemptLamports,
    rentExemptSol: preset.preverified.rentExemptSol,
    soBase64: preset.preverified.soBase64,
  };
}

function initialCheckFromPreset(preset: StudioPreset): CheckViewState {
  return {
    ok: true,
    elapsedMs: preset.preverified.safeCheckMs,
    mode: "preset_preview",
    sandboxed: false,
    compilerConnected: false,
    diagnostics: [],
    offlineNotice: null,
  };
}

function initialRunFromPreset(preset: StudioPreset): RunViewState {
  const r = preset.preverified.svmRun;
  return {
    ok: r.ok,
    elapsedMs: 4,
    mode: "preset_preview",
    sandboxed: false,
    compilerConnected: false,
    computeUnits: r.computeUnits,
    computeBudget: r.computeBudget,
    returnCode: r.returnCode,
    outcome: r.outcome,
    logs: r.logs,
    accountDelta: r.accountDelta,
    error: null,
  };
}

function formatNum(value: number): string {
  return value.toLocaleString("en-US");
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

function budgetBarPct(cu: number, budget: number): number {
  if (budget <= 0 || cu <= 0) return 2;
  return Math.max(2, Math.min(100, (cu / budget) * 100));
}

function downloadBase64Elf(soBase64: string, filename: string) {
  if (!soBase64 || typeof window === "undefined") return;
  const binary = window.atob(soBase64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  const blob = new Blob([bytes], { type: "application/octet-stream" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

/** Lightweight syntax-tinted renderer for LLVM IR lines. */
function renderIrLine(line: string, index: number) {
  const trimmed = line.trim();
  const isComment = trimmed.startsWith(";");
  const isDefine = trimmed.startsWith("define ") || trimmed.startsWith("declare ");
  const isSyscall = line.includes("inttoptr (i64 ");
  const isTarget = trimmed.startsWith("target ") || trimmed.startsWith("attributes ");

  const tone = isComment
    ? "text-white/40"
    : isSyscall
      ? "text-accent"
      : isDefine
        ? "text-bone font-semibold"
        : isTarget
          ? "text-[#93c5fd]"
          : "text-white/75";

  return (
    <div key={index} className="flex leading-[1.55] hover:bg-white/[0.03]">
      <span className="w-9 shrink-0 select-none pr-3 text-right text-white/25 tabular-nums">
        {index + 1}
      </span>
      <span className={`min-w-0 whitespace-pre ${tone}`}>{line || " "}</span>
    </div>
  );
}

/** Lightweight syntax-tinted renderer for annotated `llvm-objdump -d` lines. */
function renderDisasmLine(line: string, index: number) {
  const trimmed = line.trim();
  const isHeader =
    trimmed.endsWith(":") ||
    trimmed.startsWith("Disassembly of") ||
    trimmed.includes("file format elf64-bpf");
  const commentIdx = line.indexOf("  ; 0x");

  if (commentIdx !== -1) {
    const codePart = line.slice(0, commentIdx);
    const annotPart = line.slice(commentIdx + 2);
    return (
      <div
        key={index}
        className="flex bg-[#24090c]/55 leading-[1.55] hover:bg-[#2d0b0f]/80"
      >
        <span className="w-9 shrink-0 select-none pr-3 text-right text-white/30 tabular-nums">
          {index + 1}
        </span>
        <span className="min-w-0 whitespace-pre">
          <span className="text-bone">{codePart}</span>
          <span className="ml-2 font-semibold text-accent">{annotPart}</span>
        </span>
      </div>
    );
  }

  return (
    <div key={index} className="flex leading-[1.55] hover:bg-white/[0.03]">
      <span className="w-9 shrink-0 select-none pr-3 text-right text-white/25 tabular-nums">
        {index + 1}
      </span>
      <span
        className={`min-w-0 whitespace-pre ${
          isHeader ? "font-semibold text-bone" : "text-white/75"
        }`}
      >
        {line || " "}
      </span>
    </div>
  );
}

export function StudioClient() {
  const [presetId, setPresetId] = useState<string>(STUDIO_PRESETS[0].id);
  const preset = useMemo(
    () => STUDIO_PRESETS.find((p) => p.id === presetId) ?? STUDIO_PRESETS[0],
    [presetId],
  );

  const [source, setSource] = useState<string>(preset.safeSource);
  const [exploitActive, setExploitActive] = useState<boolean>(false);
  const [checkState, setCheckState] = useState<CheckViewState>(() => initialCheckFromPreset(preset));
  const [compileState, setCompileState] = useState<CompileViewState>(() =>
    initialCompileFromPreset(preset),
  );
  const [runState, setRunState] = useState<RunViewState>(() => initialRunFromPreset(preset));
  const [busyAction, setBusyAction] = useState<"check" | "compile" | "run" | null>(null);
  const [compilerConnected, setCompilerConnected] = useState<boolean>(false);
  const [backendSandboxed, setBackendSandboxed] = useState<boolean>(false);
  const [backendMode, setBackendMode] = useState<StudioExecutionMode>("preset_preview");

  const gutterRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    let active = true;
    fetch("/api/studio/health", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (!active || !data) return;
        const connected = Boolean(data.compilerConnected ?? data.live_backend_online);
        const sandboxed = Boolean(data.sandboxed);
        const mode = parseStudioMode(data.mode, connected, sandboxed);
        setCompilerConnected(connected);
        setBackendSandboxed(sandboxed);
        setBackendMode(mode);
      })
      .catch(() => {
        if (active) {
          setCompilerConnected(false);
          setBackendSandboxed(false);
          setBackendMode("preset_preview");
        }
      });
    return () => {
      active = false;
    };
  }, []);

  const selectPreset = useCallback((next: StudioPreset) => {
    setPresetId(next.id);
    setSource(next.safeSource);
    setExploitActive(false);
    setCheckState(initialCheckFromPreset(next));
    setCompileState(initialCompileFromPreset(next));
    setRunState(initialRunFromPreset(next));
  }, []);

  const runCheck = useCallback(async (codeToCheck: string) => {
    setBusyAction("check");
    try {
      const res = await fetch("/api/studio/check", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ source: codeToCheck }),
      });
      const data = await res.json();
      const connected = Boolean(data.compilerConnected);
      const sandboxed = Boolean(data.sandboxed);
      const mode = parseStudioMode(data.mode, connected, sandboxed);
      setCompilerConnected(connected);
      setBackendSandboxed(sandboxed);
      setBackendMode(mode);

      if (data.backend_offline) {
        setCheckState({
          ok: false,
          elapsedMs: 0,
          mode: "preset_preview",
          sandboxed: false,
          compilerConnected: false,
          diagnostics: [],
          offlineNotice: data.error ?? OFFLINE_COMPILER_NOTICE,
        });
        return;
      }
      if (!res.ok && data.error) {
        setCheckState({
          ok: false,
          elapsedMs: 0,
          mode,
          sandboxed,
          compilerConnected: connected,
          diagnostics: [
            {
              stage: "sandbox",
              code: data.code ?? "sandbox_rejected",
              message: data.error,
              line: null,
              column: null,
              snippet: null,
              hint: null,
              raw: `[sandbox] rejected ${data.code ?? "policy"}: ${data.error}`,
            },
          ],
          offlineNotice: null,
        });
        return;
      }
      setCheckState({
        ok: Boolean(data.ok),
        elapsedMs: Number(data.elapsed_ms ?? 0),
        mode,
        sandboxed,
        compilerConnected: connected,
        diagnostics: Array.isArray(data.diagnostics) ? data.diagnostics : [],
        offlineNotice: null,
      });
    } catch {
      setCompilerConnected(false);
      setBackendSandboxed(false);
      setBackendMode("preset_preview");
      setCheckState({
        ok: false,
        elapsedMs: 0,
        mode: "preset_preview",
        sandboxed: false,
        compilerConnected: false,
        diagnostics: [],
        offlineNotice: OFFLINE_COMPILER_NOTICE,
      });
    } finally {
      setBusyAction(null);
    }
  }, []);

  const runCompile = useCallback(async (codeToCompile: string) => {
    setBusyAction("compile");
    try {
      const res = await fetch("/api/studio/compile", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ source: codeToCompile }),
      });
      const data = await res.json();
      const connected = Boolean(data.compilerConnected);
      const sandboxed = Boolean(data.sandboxed);
      const mode = parseStudioMode(data.mode, connected, sandboxed);
      setCompilerConnected(connected);
      setBackendSandboxed(sandboxed);
      setBackendMode(mode);

      if (data.backend_offline) {
        setCheckState({
          ok: false,
          elapsedMs: 0,
          mode: "preset_preview",
          sandboxed: false,
          compilerConnected: false,
          diagnostics: [],
          offlineNotice: data.error ?? OFFLINE_COMPILER_NOTICE,
        });
        return;
      }
      if (!data.ok) {
        setCheckState({
          ok: false,
          elapsedMs: Number(data.elapsed_ms ?? 0),
          mode,
          sandboxed,
          compilerConnected: connected,
          diagnostics: Array.isArray(data.diagnostics)
            ? data.diagnostics
            : data.error
              ? [
                  {
                    stage: "compile",
                    code: data.code ?? "compile_error",
                    message: data.error,
                    line: null,
                    column: null,
                    snippet: null,
                    hint: null,
                    raw: data.error,
                  },
                ]
              : [],
          offlineNotice: null,
        });
        return;
      }
      setCheckState({
        ok: true,
        elapsedMs: Number(data.elapsed_ms ?? 0),
        mode,
        sandboxed,
        compilerConnected: connected,
        diagnostics: [],
        offlineNotice: null,
      });
      const syscalls: StudioSyscallRef[] = Array.isArray(data.syscalls_used)
        ? data.syscalls_used.map((s: { hash_hex?: string; hashHex?: string; name: string; count: number }) => ({
            hashHex: s.hash_hex ?? s.hashHex ?? "",
            name: s.name,
            count: s.count,
          }))
        : [];
      setCompileState({
        ok: true,
        elapsedMs: Number(data.elapsed_ms ?? 0),
        cacheHit: Boolean(data.cache_hit),
        mode,
        sandboxed,
        compilerConnected: connected,
        llvmIr: String(data.llvm_ir ?? ""),
        globalsCount: Number(data.ir_stats?.globals_count ?? 0),
        tlsCount: Number(data.ir_stats?.tls_count ?? 0),
        functionCount: Number(data.ir_stats?.function_count ?? 1),
        irLines: Number(data.ir_stats?.ir_lines ?? 0),
        annotatedDisassembly: String(data.annotated_disassembly ?? data.disassembly ?? ""),
        syscallsUsed: syscalls,
        elfSections: Array.isArray(data.elf_sections) ? data.elf_sections : [],
        elfSizeBytes: Number(data.elf_size_bytes ?? 0),
        textSizeBytes: Number(data.text_size_bytes ?? 0),
        rodataSizeBytes: Number(data.rodata_size_bytes ?? 0),
        rentExemptLamports: Number(data.rent_exempt_lamports ?? 0),
        rentExemptSol: Number(data.rent_exempt_sol ?? 0),
        soBase64: String(data.so_base64 ?? ""),
      });
    } catch {
      setCompilerConnected(false);
      setBackendSandboxed(false);
      setBackendMode("preset_preview");
      setCheckState((prev) => ({
        ...prev,
        mode: "preset_preview",
        sandboxed: false,
        compilerConnected: false,
        offlineNotice: OFFLINE_COMPILER_NOTICE,
      }));
    } finally {
      setBusyAction(null);
    }
  }, []);

  const runInSvm = useCallback(async () => {
    setBusyAction("run");
    try {
      const res = await fetch("/api/studio/run", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          source,
          presetId: preset.id,
          so_base64: compileState.soBase64,
          state_before_hex: preset.stateBeforeHex,
          ix_data_hex: preset.ixDataHex,
        }),
      });
      const data = await res.json();
      const connected = Boolean(data.compilerConnected);
      const sandboxed = Boolean(data.sandboxed);
      const mode = parseStudioMode(data.mode, connected, sandboxed);
      setCompilerConnected(connected);
      setBackendSandboxed(sandboxed);
      setBackendMode(mode);

      if (data.backend_offline) {
        setRunState((prev) => ({
          ...prev,
          mode: "preset_preview",
          sandboxed: false,
          compilerConnected: false,
          error: data.error ?? OFFLINE_COMPILER_NOTICE,
        }));
        return;
      }
      if (!data.ok && (data.code === "compile_refused" || data.code === "SANDBOX_UNAVAILABLE")) {
        setRunState((prev) => ({
          ...prev,
          ok: false,
          mode,
          sandboxed,
          compilerConnected: connected,
          error: data.error,
          outcome: data.code === "SANDBOX_UNAVAILABLE" ? "sandbox unavailable" : "refused at compile time",
        }));
        return;
      }
      setRunState({
        ok: Boolean(data.ok),
        elapsedMs: Number(data.elapsed_ms ?? 0),
        mode,
        sandboxed,
        compilerConnected: connected,
        computeUnits: Number(data.compute_units ?? 0),
        computeBudget: Number(data.compute_budget ?? 200_000),
        returnCode: Number(data.return_code ?? 0),
        outcome: String(data.outcome ?? "ok"),
        logs: Array.isArray(data.logs) ? data.logs : [],
        accountDelta:
          Array.isArray(data.account_delta) && data.account_delta.length > 0
            ? data.account_delta
            : preset.preverified.svmRun.accountDelta,
        error: data.error ?? null,
      });
    } catch {
      setCompilerConnected(false);
      setBackendSandboxed(false);
      setBackendMode("preset_preview");
      setRunState((prev) => ({
        ...prev,
        mode: "preset_preview",
        sandboxed: false,
        compilerConnected: false,
        error: OFFLINE_COMPILER_NOTICE,
      }));
    } finally {
      setBusyAction(null);
    }
  }, [compileState.soBase64, preset.id, preset.ixDataHex, preset.preverified.svmRun.accountDelta, preset.stateBeforeHex, source]);

  const toggleExploit = useCallback(async () => {
    if (!preset.exploitSource) return;
    const nextExploit = !exploitActive;
    const nextSource = nextExploit ? preset.exploitSource : preset.safeSource;
    setExploitActive(nextExploit);
    setSource(nextSource);
    await runCheck(nextSource);
    if (!nextExploit) {
      setCompileState(initialCompileFromPreset(preset));
      setRunState(initialRunFromPreset(preset));
    }
  }, [exploitActive, preset, runCheck]);

  const isModified =
    source !== preset.safeSource && (!preset.exploitSource || source !== preset.exploitSource);
  const sourceLines = useMemo(() => source.split("\n"), [source]);
  const irLines = useMemo(() => compileState.llvmIr.split("\n"), [compileState.llvmIr]);
  const disasmLines = useMemo(
    () => compileState.annotatedDisassembly.split("\n"),
    [compileState.annotatedDisassembly],
  );
  const instructionCount = useMemo(
    () => countSbpfInstructions(compileState.annotatedDisassembly),
    [compileState.annotatedDisassembly],
  );

  const diagnosticLine = checkState.diagnostics[0]?.line ?? null;
  const primaryDiag = checkState.diagnostics[0] ?? null;

  const activeBloodCu = runState.computeUnits;
  const cuBudget = runState.computeBudget > 0 ? runState.computeBudget : 200_000;
  const cuBudgetPct = (activeBloodCu / cuBudget) * 100;
  const cuHeadroom = Math.max(0, cuBudget - activeBloodCu);

  const kpiItems = useMemo(
    () => [
      {
        label: "Compiled ELF (sBPF v3)",
        value: formatBytes(compileState.elfSizeBytes),
        sub: `${instructionCount} sBPF insns · ${compileState.rentExemptSol.toFixed(6)} SOL rent · ${compileState.elapsedMs} ms`,
      },
      {
        label: "Blood SVM Compute",
        value: `${formatNum(activeBloodCu)} CU`,
        sub: `${cuBudgetPct.toFixed(3)}% of ${formatNum(cuBudget)} budget · exit ${runState.returnCode}`,
        tone: activeBloodCu < 200 ? "text-up" : "text-bone",
      },
      {
        label: "Blood 0.0.23 Check",
        value: checkState.offlineNotice
          ? "Preset Preview"
          : checkState.ok
            ? `Pass · ${checkState.elapsedMs} ms`
            : primaryDiag?.code ?? "Refused",
        sub: checkState.ok
          ? `caps: [] · 0 errors · ${checkState.mode === "live_sandboxed" ? "live_sandboxed" : "preset_preview"}`
          : primaryDiag
            ? `Refused in ${checkState.elapsedMs} ms at line ${primaryDiag.line ?? "?"}`
            : "Custom source edits require live sandboxed backend",
        tone: checkState.offlineNotice
          ? "text-[#fbbf24]"
          : checkState.ok
            ? "text-up"
            : "text-down",
      },
      {
        label: "Stripped LLVM IR",
        value: `${compileState.globalsCount} globals · ${compileState.tlsCount} TLS`,
        sub: `${compileState.rodataSizeBytes} B .rodata · ${compileState.textSizeBytes} B .text · ${compileState.irLines} lines`,
      },
    ],
    [
      activeBloodCu,
      checkState.elapsedMs,
      checkState.mode,
      checkState.offlineNotice,
      checkState.ok,
      compileState.elapsedMs,
      compileState.elfSizeBytes,
      compileState.globalsCount,
      compileState.irLines,
      compileState.rentExemptSol,
      compileState.rodataSizeBytes,
      compileState.textSizeBytes,
      compileState.tlsCount,
      cuBudget,
      cuBudgetPct,
      instructionCount,
      primaryDiag,
      runState.returnCode,
    ],
  );

  const backendStatusText =
    backendMode === "live_sandboxed" && compilerConnected
      ? "Live sandboxed compiler connected (bubblewrap)"
      : backendMode === "sandbox_unavailable"
        ? "Live compiler sandbox unavailable — refusing unsandboxed execution"
        : backendMode === "live_unsandboxed_dev" && compilerConnected
          ? "Live compiler connected (local unsandboxed)"
          : "Live compiler offline";

  return (
    <div className="space-y-5 pb-14">
      <Banner
        title="Blood Studio"
        lead="Bare-metal Blood 0.0.23 to Solana sBPF v3 compiler, 1-click compile-time exploit lab, and Blood SVM disassembler."
        art={STUDIO_HERO_ART}
      />

      {!compilerConnected && (
        <div
          role="status"
          className="flex items-start gap-2.5 rounded-[12px] border border-[#fbbf24]/30 bg-[#1a1406] px-4 py-3 text-[13px] text-[#fde68a]"
        >
          <Warning size={16} weight="bold" className="mt-0.5 shrink-0 text-[#fbbf24]" aria-hidden />
          <p className="leading-snug">{OFFLINE_COMPILER_NOTICE}</p>
        </div>
      )}

      {compilerConnected && backendMode === "sandbox_unavailable" && (
        <div
          role="alert"
          className="flex items-start gap-2.5 rounded-[12px] border border-blood/50 bg-[#1f070a] px-4 py-3 text-[13px] text-bone"
        >
          <Warning size={16} weight="bold" className="mt-0.5 shrink-0 text-down" aria-hidden />
          <p className="leading-snug">
            SANDBOX_UNAVAILABLE: bubblewrap (/usr/bin/bwrap) is required on the compiler host; refusing unsandboxed execution.
          </p>
        </div>
      )}

      {compilerConnected && (
        <>
          <ExplorerMetricStrip items={kpiItems} />

      {/* Preset selector bar */}
      <section className="overflow-hidden rounded-[14px] border border-white/10 bg-panel">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/10 bg-white/[0.025] px-4 py-2.5">
          <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
            <h2 className="text-[14px] font-semibold tracking-[-0.01em] text-bone">
              Pre-Compiled Solana Programs
            </h2>
            <span className="font-mono text-[12px] text-white/50">
              6 presets · Blood 0.0.23 + Solana LLVM v3
            </span>
          </div>
          <span
            className={`font-mono text-[12px] ${
              compilerConnected && backendSandboxed ? "text-up" : "text-[#fbbf24]"
            }`}
          >
            {backendStatusText}
          </span>
        </div>

        <div className="grid grid-cols-2 gap-2 p-3 sm:grid-cols-3 lg:grid-cols-6">
          {STUDIO_PRESETS.map((item, idx) => {
            const active = item.id === preset.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => selectPreset(item)}
                aria-pressed={active}
                className={`flex flex-col items-start rounded-[10px] border px-3 py-2.5 text-left transition-colors ${
                  active
                    ? "border-blood bg-[#22070a] text-bone"
                    : "border-white/10 bg-ink/70 text-white/75 hover:border-white/25 hover:text-bone"
                }`}
              >
                <span className="font-mono text-[12px] text-white/50 tabular-nums">
                  0{idx + 1} · {item.category}
                </span>
                <span className="mt-1 line-clamp-1 text-[13px] font-semibold leading-snug">
                  {item.shortTitle}
                </span>
                <span className="mt-1 font-mono text-[12px] text-white/60 tabular-nums">
                  {item.preverified.elfSizeBytes} B · {item.preverified.svmRun.computeUnits} CU
                </span>
              </button>
            );
          })}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-white/10 bg-ink/50 px-4 py-2 text-[12.5px]">
          <p className="text-white/75">
            <span className="font-semibold text-bone">{preset.title}:</span> {preset.summary}
          </p>
          <span className="shrink-0 font-mono text-[12px] text-white/50">
            caps: [] · target sbf-solana-solana · -mcpu=v3 -Oz
          </span>
        </div>
      </section>

      {/* 4-Pane Industrial Workbench Grid */}
      <div className="grid gap-4 lg:grid-cols-2">
        {/* PANE 1: Blood 0.0.23 Code Editor + Exploit Lab */}
        <ExplorerSection
          title="1 · Blood 0.0.23 Editor & Exploit Lab"
          right={
            <span className="font-mono text-[12px] text-white/55 tabular-nums">
              {sourceLines.length} lines · {new TextEncoder().encode(source).byteLength} B / 32 KB
            </span>
          }
          className="flex flex-col"
          bodyClassName="flex flex-1 flex-col"
        >
          {/* Interactive control toolbar */}
          <div className="flex flex-wrap items-center gap-2 border-b border-white/10 bg-ink/70 px-3.5 py-2.5">
            {preset.exploitSource && (
              <button
                type="button"
                onClick={toggleExploit}
                disabled={busyAction !== null}
                aria-pressed={exploitActive}
                className={`inline-flex h-8 items-center gap-1.5 rounded-[8px] border px-3 text-[12.5px] font-semibold transition-colors disabled:opacity-50 ${
                  exploitActive
                    ? "border-blood bg-blood text-white hover:bg-[#b81b25]"
                    : "border-blood/70 bg-[#24090c] text-accent hover:border-blood hover:bg-[#320c10] hover:text-white"
                }`}
              >
                <Bug size={14} weight="bold" aria-hidden />
                <span>
                  {exploitActive
                    ? "Restore Safe Code"
                    : `Inject Exploit: ${preset.exploitLabel ?? "Bug"}`}
                </span>
              </button>
            )}

            <button
              type="button"
              onClick={() => runCheck(source)}
              disabled={busyAction !== null}
              className="inline-flex h-8 items-center gap-1.5 rounded-[8px] border border-white/15 bg-white/[0.03] px-3 text-[12.5px] font-medium text-bone transition-colors hover:border-white/30 hover:bg-white/[0.07] disabled:opacity-50"
            >
              <ShieldCheck size={14} weight="bold" aria-hidden />
              <span>{busyAction === "check" ? "Checking…" : "Check"}</span>
            </button>

            <button
              type="button"
              onClick={() => runCompile(source)}
              disabled={busyAction !== null}
              className="inline-flex h-8 items-center gap-1.5 rounded-[8px] border border-white/15 bg-white/[0.03] px-3 text-[12.5px] font-medium text-bone transition-colors hover:border-white/30 hover:bg-white/[0.07] disabled:opacity-50"
            >
              <Cpu size={14} weight="bold" aria-hidden />
              <span>{busyAction === "compile" ? "Compiling…" : "Compile -> sBPF v3"}</span>
            </button>

            <button
              type="button"
              onClick={runInSvm}
              disabled={busyAction !== null}
              className="inline-flex h-8 items-center gap-1.5 rounded-[8px] border border-up/40 bg-up/10 px-3 text-[12.5px] font-semibold text-up transition-colors hover:border-up/70 hover:bg-up/15 disabled:opacity-50"
            >
              <Play size={13} weight="fill" aria-hidden />
              <span>{busyAction === "run" ? "Running…" : "Run in Blood SVM"}</span>
            </button>

            {(isModified || exploitActive) && (
              <button
                type="button"
                onClick={() => selectPreset(preset)}
                className="ml-auto inline-flex h-8 items-center gap-1 rounded-[8px] border border-white/12 px-2.5 text-[12px] text-white/65 transition-colors hover:border-white/25 hover:text-bone"
              >
                <ArrowCounterClockwise size={13} weight="bold" aria-hidden />
                <span>Reset</span>
              </button>
            )}
          </div>

          {/* Monospace editor with synced line-number gutter */}
          <div className="relative flex h-[360px] bg-ink font-mono text-[12.5px] leading-[1.6]">
            <div
              ref={gutterRef}
              aria-hidden
              className="w-11 shrink-0 overflow-hidden border-r border-white/10 bg-[#080809] py-3 pr-2.5 text-right select-none"
            >
              {sourceLines.map((lineText, idx) => {
                const ln = idx + 1;
                const isErrLine = diagnosticLine === ln;
                const isExploitLine = lineText.includes("EXPLOIT INJECTED");
                return (
                  <div
                    key={ln}
                    className={`tabular-nums ${
                      isErrLine
                        ? "font-bold text-down"
                        : isExploitLine
                          ? "font-bold text-accent"
                          : "text-white/30"
                    }`}
                  >
                    {ln}
                  </div>
                );
              })}
            </div>
            <textarea
              ref={editorRef}
              value={source}
              aria-label="Blood 0.0.23 source code editor"
              spellCheck={false}
              autoCapitalize="off"
              autoComplete="off"
              autoCorrect="off"
              onScroll={(e) => {
                if (gutterRef.current) gutterRef.current.scrollTop = e.currentTarget.scrollTop;
              }}
              onChange={(e) => {
                const val = e.target.value;
                setSource(val);
                if (preset.exploitSource && val === preset.exploitSource) setExploitActive(true);
                else if (val === preset.safeSource) setExploitActive(false);
              }}
              onKeyDown={(e) => {
                if (e.key === "Tab") {
                  e.preventDefault();
                  const el = e.currentTarget;
                  const start = el.selectionStart;
                  const end = el.selectionEnd;
                  const next = `${source.slice(0, start)}    ${source.slice(end)}`;
                  setSource(next);
                  requestAnimationFrame(() => {
                    el.selectionStart = el.selectionEnd = start + 4;
                  });
                }
              }}
              className="h-full w-full resize-none overflow-auto bg-transparent p-3 font-mono text-[12.5px] leading-[1.6] text-bone outline-none selection:bg-blood selection:text-white"
            />
          </div>

          {/* Verbatim Blood 0.0.23 Check & Side-by-Side Exploit Refusal Strip */}
          <div className="border-t border-white/10 bg-[#080809] p-3.5 text-[12.5px]">
            {checkState.offlineNotice ? (
              <div className="flex items-start gap-2.5 border-l-2 border-[#fbbf24] pl-3">
                <Warning size={16} weight="bold" className="mt-0.5 shrink-0 text-[#fbbf24]" aria-hidden />
                <div className="min-w-0">
                  <p className="font-semibold text-[#fbbf24]">Live compiler offline</p>
                  <p className="mt-0.5 text-white/70">{checkState.offlineNotice}</p>
                </div>
              </div>
            ) : !checkState.ok && primaryDiag ? (
              <div className="space-y-3">
                <div className="border-l-2 border-blood pl-3">
                  <div className="flex flex-wrap items-baseline justify-between gap-2">
                    <span className="font-mono text-[12.5px] font-bold text-down">
                      [{primaryDiag.stage}] rejected {primaryDiag.code}
                    </span>
                    <span className="font-mono text-[12px] text-white/50 tabular-nums">
                      Blood 0.0.23 · refused in {checkState.elapsedMs} ms
                    </span>
                  </div>
                  <pre className="mt-1.5 overflow-x-auto whitespace-pre-wrap font-mono text-[12px] leading-[1.5] text-bone/90">
                    {primaryDiag.raw}
                  </pre>
                </div>

                {/* Side-by-side unchecked runtime risk vs Blood 0.0.23 static enforcement */}
                <div className="grid gap-px overflow-hidden rounded-[9px] border border-white/10 bg-white/10 sm:grid-cols-2">
                  <div className="bg-ink p-2.5">
                    <p className="font-mono text-[12px] font-semibold text-white/55">
                      Without Static Enforcement
                    </p>
                    <p className="mt-1 text-[12px] leading-snug text-white/75">
                      {preset.uncheckedBehavior}
                    </p>
                  </div>
                  <div className="bg-[#160608] p-2.5">
                    <p className="font-mono text-[12px] font-semibold text-accent">
                      Blood 0.0.23 · {checkState.elapsedMs} ms
                    </p>
                    <p className="mt-1 text-[12px] leading-snug text-bone">
                      {preset.bloodGuarantee}
                    </p>
                  </div>
                </div>
              </div>
            ) : (
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-up">
                  <Check size={14} weight="bold" aria-hidden />
                  <span className="font-mono text-[12px] font-semibold">
                    Blood 0.0.23 check passed · 0 errors · {checkState.elapsedMs} ms
                  </span>
                </div>
                <span className="font-mono text-[12px] text-white/55">
                  {checkState.mode === "live_sandboxed"
                    ? "live_sandboxed compiler"
                    : checkState.mode === "live_unsandboxed_dev"
                      ? "live_unsandboxed_dev compiler"
                      : "preset_preview artifact"}{" "}
                  · caps: []
                </span>
              </div>
            )}
          </div>
        </ExplorerSection>

        {/* PANE 2: Stripped LLVM IR (.ll) */}
        <ExplorerSection
          title="2 · Stripped LLVM IR (.ll)"
          right={
            <>
              <span className="font-mono text-[12px] text-white/55 tabular-nums">
                {compileState.globalsCount} globals · {compileState.tlsCount} TLS ·{" "}
                {compileState.rodataSizeBytes} B .rodata
              </span>
              <CopyHashButton value={compileState.llvmIr} label="Copy IR" />
            </>
          }
          className="flex flex-col"
          bodyClassName="flex flex-1 flex-col"
        >
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/10 bg-ink/70 px-3.5 py-2 font-mono text-[12px] text-white/55">
            <span>blood --emit ir -&gt; llvm-link -&gt; retarget -&gt; opt globaldce -&gt; clang -Oz</span>
            <span className="tabular-nums text-white/65">
              {compileState.functionCount} fn · {compileState.irLines} lines
            </span>
          </div>
          <div className="h-[448px] flex-1 overflow-auto bg-ink p-3 font-mono text-[12px]">
            {irLines.map((line, idx) => renderIrLine(line, idx))}
          </div>
        </ExplorerSection>

        {/* PANE 3: Annotated sBPF v3 Disassembly + ELF Breakdown + .so Download */}
        <ExplorerSection
          title="3 · Annotated sBPF v3 Disassembly"
          right={
            <>
              <CopyHashButton value={compileState.annotatedDisassembly} label="Copy asm" />
              <button
                type="button"
                onClick={() => downloadBase64Elf(compileState.soBase64, `${preset.id}.so`)}
                disabled={!compileState.soBase64}
                className="inline-flex h-7 items-center gap-1.5 rounded-[7px] border border-blood/60 bg-[#24090c] px-2.5 text-[12px] font-semibold text-bone transition-colors hover:border-blood hover:bg-blood disabled:opacity-40"
              >
                <DownloadSimple size={13} weight="bold" aria-hidden />
                <span>Download .so ({compileState.elfSizeBytes} B)</span>
              </button>
            </>
          }
          className="flex flex-col"
          bodyClassName="flex flex-1 flex-col"
        >
          {/* Murmur3 syscall resolution summary */}
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/10 bg-ink/70 px-3.5 py-2 font-mono text-[12px]">
            <span className="text-white/55">
              {instructionCount} sBPF v3 insns · Murmur3 syscalls:
            </span>
            <span className="text-accent">
              {compileState.syscallsUsed.length > 0
                ? compileState.syscallsUsed
                    .map((s) => `${s.hashHex} -> ${s.name}`)
                    .join(" · ")
                : "none (pure sBPF instructions)"}
            </span>
          </div>

          <div className="h-[296px] flex-1 overflow-auto bg-ink p-3 font-mono text-[12px]">
            {disasmLines.map((line, idx) => renderDisasmLine(line, idx))}
          </div>

          {/* ELF Section Breakdown & Rent Economics */}
          <div className="border-t border-white/10 bg-[#080809] p-3.5">
            <div className="grid grid-cols-2 gap-px overflow-hidden rounded-[9px] border border-white/10 bg-white/10 sm:grid-cols-4">
              {compileState.elfSections.map((sec) => (
                <div key={sec.name} className="bg-panel px-3 py-2">
                  <div className="font-mono text-[12px] text-white/55">
                    {sec.name} ({sec.flags})
                  </div>
                  <div className="mt-0.5 font-mono text-[14px] font-bold text-bone tabular-nums">
                    {sec.size} B
                  </div>
                  <div className="font-mono text-[12px] text-white/45 tabular-nums">
                    off 0x{sec.offset.toString(16)}
                  </div>
                </div>
              ))}
              <div className="bg-panel px-3 py-2">
                <div className="font-mono text-[12px] text-white/55">Rent-Exempt</div>
                <div className="mt-0.5 font-mono text-[14px] font-bold text-up tabular-nums">
                  {compileState.rentExemptSol.toFixed(5)} SOL
                </div>
                <div className="font-mono text-[12px] text-white/50 tabular-nums">
                  {formatNum(compileState.rentExemptLamports)} lamports
                </div>
              </div>
            </div>
          </div>
        </ExplorerSection>

        {/* PANE 4: Blood SVM Execution & Measured Metrics */}
        <ExplorerSection
          title="4 · Blood SVM Execution & Measured Metrics"
          right={
            <span className="font-mono text-[12px] tabular-nums">
              <span className={runState.ok ? "font-semibold text-up" : "font-semibold text-down"}>
                {runState.outcome} (exit {runState.returnCode})
              </span>
              <span className="text-white/50">
                {" "}
                · {formatNum(activeBloodCu)} / {formatNum(cuBudget)} CU
              </span>
            </span>
          }
          className="flex flex-col"
          bodyClassName="flex flex-1 flex-col divide-y divide-white/10"
        >
          {/* Real Measured Blood sBPF v3 Compiler & Blood SVM Telemetry */}
          <div className="space-y-3 bg-panel p-4">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <span className="text-[12.5px] font-semibold text-bone">
                Measured Blood sBPF v3 Output &amp; Compute Budget
              </span>
              <span className="font-mono text-[12px] font-semibold text-up tabular-nums">
                {cuBudgetPct.toFixed(3)}% of {formatNum(cuBudget)} CU budget
              </span>
            </div>

            <div className="space-y-1.5">
              <div className="flex items-baseline justify-between text-[12px]">
                <span className="font-semibold text-bone">Blood SVM Measured CU</span>
                <span className="font-mono font-bold text-bone tabular-nums">
                  {formatNum(activeBloodCu)} CU · {formatNum(cuHeadroom)} CU headroom
                </span>
              </div>
              <div className="h-2.5 w-full overflow-hidden rounded-[4px] bg-well">
                <div
                  className="h-full bg-blood transition-all duration-300"
                  style={{ width: `${budgetBarPct(activeBloodCu, cuBudget)}%` }}
                />
              </div>
            </div>

            <div className="grid grid-cols-2 gap-px overflow-hidden rounded-[9px] border border-white/10 bg-white/10 sm:grid-cols-4">
              <div className="bg-ink px-3 py-2">
                <div className="font-mono text-[12px] text-white/55">ELF Size</div>
                <div className="mt-0.5 font-mono text-[14px] font-bold text-bone tabular-nums">
                  {formatNum(compileState.elfSizeBytes)} B
                </div>
              </div>
              <div className="bg-ink px-3 py-2">
                <div className="font-mono text-[12px] text-white/55">sBPF Insns</div>
                <div className="mt-0.5 font-mono text-[14px] font-bold text-bone tabular-nums">
                  {formatNum(instructionCount)}
                </div>
              </div>
              <div className="bg-ink px-3 py-2">
                <div className="font-mono text-[12px] text-white/55">Compile Time</div>
                <div className="mt-0.5 font-mono text-[14px] font-bold text-bone tabular-nums">
                  {formatNum(compileState.elapsedMs)} ms
                </div>
              </div>
              <div className="bg-ink px-3 py-2">
                <div className="font-mono text-[12px] text-white/55">Execution CU</div>
                <div className="mt-0.5 font-mono text-[14px] font-bold text-up tabular-nums">
                  {formatNum(activeBloodCu)} CU
                </div>
              </div>
            </div>
          </div>

          {/* Verbatim Blood SVM Execution Logs */}
          <div className="bg-ink p-3.5">
            <div className="mb-2 flex items-center justify-between font-mono text-[12px] text-white/55">
              <span className="inline-flex items-center gap-1.5">
                <TerminalWindow size={14} weight="bold" aria-hidden />
                <span>Blood SVM Program Logs</span>
              </span>
              <span className="tabular-nums">
                {runState.mode === "live_sandboxed"
                  ? "live_sandboxed svm"
                  : runState.mode === "live_unsandboxed_dev"
                    ? "live_unsandboxed_dev svm"
                    : "preset_preview trace"}{" "}
                · {runState.elapsedMs} ms
              </span>
            </div>
            {runState.error && (
              <p className="mb-2 border-l-2 border-down pl-2.5 font-mono text-[12px] text-down">
                {runState.error}
              </p>
            )}
            <div className="max-h-[145px] overflow-auto font-mono text-[12px] leading-[1.6]">
              {runState.logs.map((line, idx) => {
                const isSuccess = line.endsWith(" success");
                const isUnits = line.includes("compute units");
                const isDataLog = line.startsWith("Program log:");
                return (
                  <div
                    key={idx}
                    className={
                      isSuccess
                        ? "text-up"
                        : isUnits
                          ? "text-bone"
                          : isDataLog
                            ? "text-accent"
                            : "text-white/60"
                    }
                  >
                    {line}
                  </div>
                );
              })}
            </div>
          </div>

          {/* Account State Delta Table */}
          <div className="flex-1 bg-[#080809] p-3.5">
            <div className="mb-2 flex items-center justify-between font-mono text-[12px] text-white/55">
              <span>Account State Delta (Account #1 · Program-Owned)</span>
              <span>little-endian u64 words</span>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-left font-mono text-[12px] tabular-nums">
                <thead>
                  <tr className="border-b border-white/10 text-[12px] text-white/55">
                    <th className="py-1.5 pr-3 font-medium">Field</th>
                    <th className="py-1.5 pr-3 font-medium">Offset</th>
                    <th className="py-1.5 pr-3 text-right font-medium">Before</th>
                    <th className="py-1.5 pr-3 text-right font-medium">After</th>
                    <th className="py-1.5 text-right font-medium">Delta</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-white/5">
                  {runState.accountDelta.map((entry) => {
                    const delta = entry.after - entry.before;
                    const deltaStr = delta >= 0 ? `+${formatNum(delta)}` : formatNum(delta);
                    return (
                      <tr key={`${entry.label}-${entry.offset}`} className="hover:bg-white/[0.02]">
                        <td className="py-1.5 pr-3 text-bone">{entry.label}</td>
                        <td className="py-1.5 pr-3 text-white/50">+{entry.offset}B</td>
                        <td className="py-1.5 pr-3 text-right text-white/60">
                          {formatNum(entry.before)}
                        </td>
                        <td className="py-1.5 pr-3 text-right font-semibold text-bone">
                          {formatNum(entry.after)}
                        </td>
                        <td
                          className={`py-1.5 text-right font-semibold ${
                            delta > 0 ? "text-up" : delta < 0 ? "text-accent" : "text-white/50"
                          }`}
                        >
                          {deltaStr}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        </ExplorerSection>
      </div>
        </>
      )}
    </div>
  );
}
