"use client";

import { ArrowClockwise, Check, Copy, Play, Stop } from "@phosphor-icons/react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ExplorerSection } from "@/components/explorer/ExplorerParts";
import { toClipboard } from "@/lib/clipboard";
import {
  BENCHMARK_CASES,
  type BenchmarkPartialRow,
  type BenchmarkPhase,
  type BenchmarkRowResult,
  type BenchmarkSideResult,
  COMPETITOR_PRESETS,
  type CompetitorPreset,
  computeBenchmarkSummary,
  DIRECT_BLOOD_RPC_ENDPOINT,
  formatBenchmarkProof,
  runRpcBenchmark,
  validateCustomRpcUrl,
} from "@/lib/rpc-benchmark";

const PRESET_TABS: readonly { key: CompetitorPreset; label: string }[] = [
  { key: "publicnode", label: "PublicNode" },
  { key: "solana", label: "Solana Mainnet" },
  { key: "custom", label: "Custom RPC" },
];

function safeHostname(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    return parsed.hostname || null;
  } catch {
    return null;
  }
}

const BLOOD_DIRECT_HOST = safeHostname(DIRECT_BLOOD_RPC_ENDPOINT) ?? "rpc.bloodclient.app";

function getCompetitorMeta(
  preset: CompetitorPreset,
  customUrl: string,
): { fullLabel: string; shortLabel: string; displayTarget: string } {
  if (preset === "publicnode") {
    return {
      fullLabel: COMPETITOR_PRESETS.publicnode.label,
      shortLabel: "PublicNode",
      displayTarget: COMPETITOR_PRESETS.publicnode.url,
    };
  }
  if (preset === "solana") {
    return {
      fullLabel: COMPETITOR_PRESETS.solana.label,
      shortLabel: "Solana Mainnet",
      displayTarget: COMPETITOR_PRESETS.solana.url,
    };
  }
  const validation = validateCustomRpcUrl(customUrl);
  const host = validation.ok ? safeHostname(validation.url) : null;
  return {
    fullLabel: host ?? "Custom RPC",
    shortLabel: host ?? "Custom RPC",
    displayTarget: host ? `https://${host}` : "Custom HTTPS endpoint",
  };
}

function barWidthPct(ms: number, maxMs: number): number {
  if (!Number.isFinite(ms) || ms <= 0 || !Number.isFinite(maxMs) || maxMs <= 0) return 6;
  return Math.max(6, Math.min(100, Math.round((ms / maxMs) * 100)));
}

function formatCompetitorError(side: BenchmarkSideResult): { text: string; tone: string } {
  if (side.httpStatus === 429) {
    return { text: "429 Rate Limited", tone: "text-[#fbbf24]" };
  }
  if (side.httpStatus === 401 || side.httpStatus === 403) {
    return { text: "403 Blocked", tone: "text-down" };
  }
  if (side.error && /timeout/i.test(side.error)) {
    return { text: side.error, tone: "text-[#fbbf24]" };
  }
  return { text: side.error ?? "CORS / Unreachable", tone: "text-down" };
}

function formatServerMs(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "";
  return String(Math.round(ms * 100) / 100);
}

function formatRatio(ratio: number): string {
  if (!Number.isFinite(ratio) || ratio <= 0) return "1.00";
  return ratio >= 10 ? ratio.toFixed(1) : ratio.toFixed(2);
}

function renderDelta(
  row: BenchmarkPartialRow | null,
  isActive: boolean,
): { text: string; tone: string } {
  if (!row || !row.blood || !row.competitor) {
    return isActive
      ? { text: "Racing…", tone: "text-accent" }
      : { text: "—", tone: "text-white/35" };
  }

  if (row.blood.ok && row.competitor.ok && row.speedup !== null) {
    if (row.speedup >= 1.05) {
      return { text: `${row.speedup.toFixed(1)}x`, tone: "font-bold text-up" };
    }
    if (row.speedup >= 0.95) {
      return { text: "1.0x", tone: "font-medium text-white/75" };
    }
    return { text: `${row.speedup.toFixed(1)}x`, tone: "font-medium text-[#fbbf24]" };
  }

  if (row.blood.ok && !row.competitor.ok) {
    if (row.competitor.httpStatus === 429) {
      return { text: "Survived 429", tone: "font-semibold text-up" };
    }
    if (row.competitor.httpStatus === 401 || row.competitor.httpStatus === 403) {
      return { text: "No 403", tone: "font-semibold text-up" };
    }
    return { text: "Blood OK", tone: "font-semibold text-up" };
  }

  if (!row.blood.ok && row.competitor.ok) {
    return { text: "Blood err", tone: "font-semibold text-down" };
  }

  return { text: "—", tone: "text-white/40" };
}

/**
 * Interactive browser-measured head-to-head benchmark comparing direct Blood RPC
 * (`https://rpc.bloodclient.app`) against PublicNode, Solana Mainnet, or any user-supplied HTTPS RPC endpoint.
 */
export function RpcBenchmark() {
  const [preset, setPreset] = useState<CompetitorPreset>("publicnode");
  const [customUrl, setCustomUrl] = useState("");
  const [customTouched, setCustomTouched] = useState(false);

  const [running, setRunning] = useState(false);
  const [phase, setPhase] = useState<"idle" | BenchmarkPhase>("idle");
  const [activeIndex, setActiveIndex] = useState<number | null>(null);
  const [partialRows, setPartialRows] = useState<Record<string, BenchmarkPartialRow>>({});
  const [runCompetitorLabel, setRunCompetitorLabel] = useState<string>(
    COMPETITOR_PRESETS.publicnode.label,
  );
  const [runShortLabel, setRunShortLabel] = useState<string>("PublicNode");
  const [copiedProof, setCopiedProof] = useState(false);

  const abortRef = useRef<AbortController | null>(null);
  const runIdRef = useRef(0);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const customInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      clearTimeout(copyTimerRef.current);
    };
  }, []);

  const customValidation = useMemo(() => validateCustomRpcUrl(customUrl), [customUrl]);
  const selectedMeta = useMemo(
    () => getCompetitorMeta(preset, customUrl),
    [preset, customUrl],
  );

  const rows = useMemo<BenchmarkRowResult[]>(() => {
    const completed: BenchmarkRowResult[] = [];
    for (const item of BENCHMARK_CASES) {
      const partial = partialRows[item.id];
      if (partial && partial.blood !== null && partial.competitor !== null) {
        completed.push({
          id: partial.id,
          label: partial.label,
          method: partial.method,
          detail: partial.detail,
          blood: partial.blood,
          competitor: partial.competitor,
          speedup: partial.speedup,
        });
      }
    }
    return completed;
  }, [partialRows]);

  const summary = useMemo(() => computeBenchmarkSummary(rows), [rows]);

  const scaleMaxMs = useMemo(() => {
    let peak = 100;
    for (const partial of Object.values(partialRows)) {
      if (partial.blood?.ok && partial.blood.ms > peak) peak = partial.blood.ms;
      if (partial.competitor?.ok && partial.competitor.ms > peak) peak = partial.competitor.ms;
    }
    return peak;
  }, [partialRows]);

  const detectedEdgeColo = useMemo(() => {
    for (const partial of Object.values(partialRows)) {
      const colo = partial.blood?.edgeColo?.trim();
      if (colo) return colo;
    }
    return null;
  }, [partialRows]);

  const totalCases = BENCHMARK_CASES.length;
  const hasRows = rows.length > 0;
  const hasAnyResult = Object.keys(partialRows).length > 0;
  const showSummary = running || hasAnyResult;
  const activeLabel = showSummary ? runShortLabel : selectedMeta.shortLabel;
  const activeFullLabel = showSummary ? runCompetitorLabel : selectedMeta.fullLabel;

  const handleCancel = useCallback(() => {
    runIdRef.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;
    setRunning(false);
    setPhase("idle");
    setActiveIndex(null);
  }, []);

  const handleSelectPreset = (next: CompetitorPreset) => {
    if (next === preset) return;
    if (running) handleCancel();
    setPreset(next);
    setPartialRows({});
    setCopiedProof(false);
    if (next !== "custom") {
      setCustomTouched(false);
    }
  };

  const handleRunRace = useCallback(async () => {
    let targetUrl: string;
    let targetFullLabel: string;
    let targetShortLabel: string;

    if (preset === "custom") {
      setCustomTouched(true);
      const checked = validateCustomRpcUrl(customUrl);
      if (!checked.ok) {
        customInputRef.current?.focus();
        return;
      }
      targetUrl = checked.url;
      const host = safeHostname(checked.url) ?? "Custom RPC";
      targetFullLabel = host;
      targetShortLabel = host;
    } else {
      targetUrl = COMPETITOR_PRESETS[preset].url;
      targetFullLabel = COMPETITOR_PRESETS[preset].label;
      targetShortLabel = preset === "publicnode" ? "PublicNode" : "Solana Mainnet";
    }

    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const runId = runIdRef.current + 1;
    runIdRef.current = runId;

    setPartialRows({});
    setCopiedProof(false);
    setRunCompetitorLabel(targetFullLabel);
    setRunShortLabel(targetShortLabel);
    setPhase("warmup");
    setActiveIndex(null);
    setRunning(true);

    try {
      await runRpcBenchmark({
        competitorUrl: targetUrl,
        signal: controller.signal,
        onPhase: (nextPhase) => {
          if (runIdRef.current !== runId) return;
          setPhase(nextPhase);
          if (nextPhase === "racing") {
            setActiveIndex(0);
          }
        },
        onSide: (_side, _result, partialRow, index) => {
          if (runIdRef.current !== runId) return;
          setActiveIndex((prev) => (prev === null || prev < index ? index : prev));
          setPartialRows((prev) => ({
            ...prev,
            [partialRow.id]: partialRow,
          }));
        },
        onRow: (row, index, total) => {
          if (runIdRef.current !== runId) return;
          setPartialRows((prev) => ({
            ...prev,
            [row.id]: row,
          }));
          setActiveIndex(index + 1 < total ? index + 1 : null);
        },
      });
    } finally {
      if (runIdRef.current === runId) {
        abortRef.current = null;
        setRunning(false);
        setPhase("idle");
        setActiveIndex(null);
      }
    }
  }, [preset, customUrl]);

  const handleCopyProof = async () => {
    if (rows.length === 0) return;
    const proof = formatBenchmarkProof(rows, activeFullLabel);
    if (!(await toClipboard(proof))) return;
    setCopiedProof(true);
    clearTimeout(copyTimerRef.current);
    copyTimerRef.current = setTimeout(() => setCopiedProof(false), 1500);
  };

  // Summary strip competitor failure label when every completed competitor call failed.
  const competitorFailureHeadline = useMemo(() => {
    if (rows.length === 0 || summary.competitorSuccesses > 0) return null;
    if (rows.some((r) => r.competitor.httpStatus === 429)) return "429 Rate Limited";
    if (rows.some((r) => r.competitor.httpStatus === 401 || r.competitor.httpStatus === 403)) {
      return "403 Blocked";
    }
    if (rows.some((r) => r.competitor.error && /cors/i.test(r.competitor.error))) {
      return "CORS / Blocked";
    }
    return "Blocked / Failed";
  }, [rows, summary.competitorSuccesses]);

  // Honest shared-row speed delta headline for the 3rd summary cell.
  const speedDeltaDisplay = useMemo(() => {
    if (summary.sharedCount > 0 && summary.speedupRatio !== null) {
      if (summary.winner === "blood") {
        return { text: `${formatRatio(summary.speedupRatio)}x faster`, tone: "text-up" };
      }
      if (summary.winner === "tie") {
        return { text: "Parity (1.00x)", tone: "text-bone" };
      }
      return {
        text: `${formatRatio(1 / summary.speedupRatio)}x slower`,
        tone: "text-[#fbbf24]",
      };
    }
    if (summary.bloodOkCount > 0 && summary.peerOkCount === 0 && rows.length > 0) {
      if (rows.some((r) => r.competitor.httpStatus === 429)) {
        return { text: "Survived 429", tone: "text-up" };
      }
      if (rows.some((r) => r.competitor.httpStatus === 401 || r.competitor.httpStatus === 403)) {
        return { text: "Zero auth needed", tone: "text-up" };
      }
      return { text: `Blood ${summary.bloodOkCount}/${rows.length} ok`, tone: "text-up" };
    }
    if (running) {
      return {
        text: phase === "warmup" ? "Warming…" : "Measuring…",
        tone: "text-white/60",
      };
    }
    return { text: "—", tone: "text-white/45" };
  }, [phase, rows, running, summary]);

  const speedDeltaSubline = useMemo(() => {
    if (summary.sharedCount > 0) {
      const callsWord = summary.sharedCount === 1 ? "call" : "calls";
      return `on ${summary.sharedCount} shared ${callsWord} · Blood ${summary.bloodOkCount}/${summary.totalCount} vs ${activeLabel} ${summary.peerOkCount}/${summary.totalCount}`;
    }
    if (rows.length > 0) {
      return `Blood ${summary.bloodOkCount}/${summary.totalCount} vs ${activeLabel} ${summary.peerOkCount}/${summary.totalCount} · 0 shared`;
    }
    if (running) {
      return phase === "warmup"
        ? "Equal 1-ping keep-alive warm-up"
        : `Live browser RTT · call ${Math.min(rows.length + 1, totalCases)}/${totalCases}`;
    }
    return "Live browser RTT";
  }, [activeLabel, phase, rows.length, running, summary, totalCases]);

  const headerRight = useMemo(() => {
    if (running) {
      if (phase === "warmup") {
        return (
          <span className="font-mono text-[12px] tabular-nums text-accent">
            Warming sockets · 1-ping keep-alive
          </span>
        );
      }
      const currentCall =
        activeIndex !== null ? activeIndex + 1 : Math.min(rows.length + 1, totalCases);
      return (
        <span className="font-mono text-[12px] tabular-nums text-accent">
          Racing {currentCall}/{totalCases} · browser-measured
        </span>
      );
    }
    if (!hasRows) {
      return (
        <span className="font-mono text-[12px] tabular-nums text-white/65">
          Direct · {BLOOD_DIRECT_HOST} · {totalCases} live calls
        </span>
      );
    }
    const rpcTone =
      summary.bloodTotalExternalRpcCalls === 0 ? "text-up" : "text-[#fbbf24]";
    if (
      summary.sharedCount > 0 &&
      summary.bloodSharedAvgMs !== null &&
      summary.peerSharedAvgMs !== null
    ) {
      return (
        <span className="font-mono text-[12px] tabular-nums text-white/75">
          Blood {summary.bloodSharedAvgMs}ms vs {summary.peerSharedAvgMs}ms ({summary.sharedCount}{" "}
          shared) ·{" "}
          <span className={`font-semibold ${rpcTone}`}>
            {summary.bloodTotalExternalRpcCalls} external RPC
          </span>
        </span>
      );
    }
    if (summary.bloodAvgMs !== null) {
      return (
        <span className="font-mono text-[12px] tabular-nums text-white/75">
          Blood avg {summary.bloodAvgMs}ms · {activeLabel} {summary.peerOkCount}/
          {rows.length} ok ·{" "}
          <span className={`font-semibold ${rpcTone}`}>
            {summary.bloodTotalExternalRpcCalls} external RPC
          </span>
        </span>
      );
    }
    return (
      <span className="font-mono text-[12px] tabular-nums text-white/65">
        {summary.bloodOkCount}/{rows.length} Blood ok ·{" "}
        <span className={`font-semibold ${rpcTone}`}>
          {summary.bloodTotalExternalRpcCalls} external RPC
        </span>
      </span>
    );
  }, [activeIndex, activeLabel, hasRows, phase, rows.length, running, summary, totalCases]);

  const showCustomError = preset === "custom" && customTouched && !customValidation.ok;

  return (
    <div id="speed-test" className="min-w-0 scroll-mt-24">
      <ExplorerSection title="Live RPC Speed Test" right={headerRight} className="min-w-0">
      {/* Top Control Bar */}
      <div className="border-b border-white/10 bg-white/[0.015] px-4 py-3">
        <div className="flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between">
          {/* Competitor Segmented Selector */}
          <div
            role="tablist"
            aria-label="Competitor RPC endpoint"
            className="inline-flex w-full items-center rounded-[8px] border border-white/10 bg-ink p-0.5 sm:w-auto"
          >
            {PRESET_TABS.map((tab) => {
              const selected = preset === tab.key;
              return (
                <button
                  key={tab.key}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  onClick={() => handleSelectPreset(tab.key)}
                  className={`flex-1 whitespace-nowrap rounded-[6px] px-2 py-1.5 text-[11.5px] font-semibold transition-colors sm:flex-none sm:px-3 sm:py-1 sm:text-[12px] ${
                    selected ? "bg-well text-bone" : "text-white/60 hover:text-white/90"
                  }`}
                >
                  {tab.label}
                </button>
              );
            })}
          </div>

          {/* Primary Race CTA + Copy Proof */}
          <div className="flex flex-wrap items-center gap-2">
            {running ? (
              <button
                type="button"
                onClick={handleCancel}
                className="inline-flex h-9 items-center gap-1.5 rounded-[8px] border border-down/50 bg-down/15 px-3.5 text-[12.5px] font-semibold text-bone transition-colors hover:border-down/75 hover:bg-down/25"
              >
                <Stop size={13} weight="fill" aria-hidden />
                <span>Cancel</span>
              </button>
            ) : (
              <button
                type="button"
                onClick={() => void handleRunRace()}
                className="inline-flex h-9 items-center gap-1.5 rounded-[8px] bg-blood px-4 text-[12.5px] font-semibold text-white transition-colors hover:bg-[#e52a35]"
              >
                {hasRows ? (
                  <ArrowClockwise size={14} weight="bold" aria-hidden />
                ) : (
                  <Play size={13} weight="fill" aria-hidden />
                )}
                <span>{hasRows ? "Re-run Race" : "Run Live Race"}</span>
              </button>
            )}

            {hasRows && (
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
            )}
          </div>
        </div>

        {/* Custom HTTPS RPC Input */}
        {preset === "custom" ? (
          <div className="mt-3 space-y-1.5">
            <label htmlFor="benchmark-custom-rpc" className="sr-only">
              Custom HTTPS RPC URL
            </label>
            <input
              ref={customInputRef}
              id="benchmark-custom-rpc"
              type="url"
              inputMode="url"
              autoComplete="off"
              spellCheck={false}
              value={customUrl}
              onChange={(e) => {
                setCustomUrl(e.target.value);
                if (!customTouched && e.target.value.trim().length > 0) {
                  setCustomTouched(true);
                }
              }}
              onBlur={() => {
                if (customUrl.trim().length > 0) setCustomTouched(true);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !running) {
                  e.preventDefault();
                  void handleRunRace();
                }
              }}
              placeholder="https://your-rpc-endpoint.com"
              aria-invalid={showCustomError}
              className={`block h-9 w-full min-w-0 rounded-[8px] border bg-ink px-3 font-mono text-[12.5px] text-bone placeholder:text-white/35 transition-colors focus:outline-none ${
                showCustomError
                  ? "border-down/70 focus:border-down"
                  : "border-white/12 focus:border-accent/65"
              }`}
            />
            <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 text-[11.5px]">
              <p className="text-white/55">
                Direct · {BLOOD_DIRECT_HOST} (Amsterdam) vs your browser-direct RPC · equal 1-ping keep-alive warm-up on both endpoints — key never touches Blood servers
              </p>
              {showCustomError && !customValidation.ok && (
                <p role="alert" className="font-mono text-[11.5px] text-down">
                  {customValidation.reason}
                </p>
              )}
            </div>
          </div>
        ) : (
          <p className="mt-2.5 break-words font-mono text-[11px] text-white/55">
            Direct · {BLOOD_DIRECT_HOST} (Amsterdam) vs{" "}
            {safeHostname(selectedMeta.displayTarget) ?? selectedMeta.displayTarget}
            {" · "}equal 1-ping keep-alive warm-up on both endpoints before timed calls
          </p>
        )}
      </div>

      {/* Compact 3-Column Hairline Summary Strip (visible once race starts or finishes) */}
      {showSummary && (
        <dl
          aria-label="Live RPC benchmark summary"
          className="grid grid-cols-1 gap-px border-b border-white/10 bg-white/10 sm:grid-cols-3"
        >
          {/* Blood RPC Avg */}
          <div className="min-w-0 bg-panel px-4 py-3">
            <dt className="truncate text-[11.5px] font-medium text-white/60">
              {summary.sharedCount > 0 && summary.sharedCount < summary.bloodOkCount
                ? `Blood RPC Avg · ${summary.sharedCount} Shared`
                : detectedEdgeColo
                  ? `Blood RPC Avg · ${detectedEdgeColo} Edge`
                  : "Blood RPC Avg · Direct"}
            </dt>
            <dd
              title={
                summary.bloodAllAvgMs !== null &&
                summary.sharedCount > 0 &&
                summary.sharedCount < summary.bloodOkCount
                  ? `Shared ${summary.sharedCount}-call avg: ${summary.bloodAvgMs} ms · All ${summary.bloodOkCount} ok avg: ${summary.bloodAllAvgMs} ms`
                  : undefined
              }
              className={`mt-1 truncate font-mono text-[18px] font-bold leading-tight tabular-nums sm:text-[20px] ${
                summary.bloodAvgMs !== null
                  ? "text-bone"
                  : running
                    ? "text-white/60"
                    : "text-down"
              }`}
            >
              {summary.bloodAvgMs !== null
                ? `${summary.bloodAvgMs} ms`
                : running
                  ? phase === "warmup"
                    ? "Warming…"
                    : "Running…"
                  : "Failed"}
            </dd>
            <p className="mt-1 truncate font-mono text-[11.5px] tabular-nums text-white/60">
              {summary.bloodOkCount}/{totalCases} ok ·{" "}
              <span
                className={
                  summary.bloodTotalExternalRpcCalls === 0
                    ? "font-semibold text-up"
                    : "font-semibold text-[#fbbf24]"
                }
              >
                {summary.bloodTotalExternalRpcCalls} external RPC
              </span>
            </p>
          </div>

          {/* Competitor Avg */}
          <div className="min-w-0 bg-panel px-4 py-3">
            <dt className="truncate text-[11.5px] font-medium text-white/60">
              {summary.sharedCount > 0 && summary.sharedCount < totalCases
                ? `${activeLabel} Avg · ${summary.sharedCount} Shared`
                : `${activeLabel} Avg`}
            </dt>
            <dd
              className={`mt-1 truncate font-mono text-[18px] font-bold leading-tight tabular-nums sm:text-[20px] ${
                summary.peerAvgMs !== null
                  ? "text-white/85"
                  : competitorFailureHeadline
                    ? "text-down"
                    : "text-white/60"
              }`}
            >
              {summary.peerAvgMs !== null
                ? `${summary.peerAvgMs} ms`
                : competitorFailureHeadline ??
                  (running ? (phase === "warmup" ? "Warming…" : "Running…") : "—")}
            </dd>
            <p className="mt-1 truncate font-mono text-[11.5px] tabular-nums text-white/60">
              {summary.peerOkCount}/{totalCases} ok
              {rows.length > summary.peerOkCount
                ? ` · ${rows.length - summary.peerOkCount} failed`
                : ""}
            </p>
          </div>

          {/* Speed Delta */}
          <div className="min-w-0 bg-panel px-4 py-3">
            <dt className="truncate text-[11.5px] font-medium text-white/60">Speed Delta</dt>
            <dd
              title={
                summary.deltaMs !== null && summary.sharedCount > 0
                  ? `${summary.deltaMs >= 0 ? "-" : "+"}${Math.abs(summary.deltaMs)} ms avg RTT on ${summary.sharedCount} shared calls`
                  : undefined
              }
              className={`mt-1 truncate font-mono text-[18px] font-bold leading-tight tabular-nums sm:text-[20px] ${speedDeltaDisplay.tone}`}
            >
              {speedDeltaDisplay.text}
            </dd>
            <p
              title={speedDeltaSubline}
              className="mt-1 truncate font-mono text-[11.5px] tabular-nums text-white/60"
            >
              {speedDeltaSubline}
            </p>
          </div>
        </dl>
      )}

      {/* Compact 2x3 Pre-Run Suite Grid vs Full Live Head-to-Head Race Table */}
      {!showSummary ? (
        <ul className="grid grid-cols-1 gap-px bg-white/10 sm:grid-cols-2 lg:grid-cols-3">
          {BENCHMARK_CASES.map((item) => (
            <li key={item.id} className="min-w-0 bg-panel px-4 py-2.5">
              <span className="block truncate font-mono text-[12.5px] font-semibold text-bone">
                {item.method}
              </span>
              <p className="mt-0.5 truncate text-[11.5px] text-white/55">{item.detail}</p>
            </li>
          ))}
        </ul>
      ) : (
        <>
          {/* Desktop Table Header */}
          <div className="hidden border-b border-white/10 bg-white/[0.02] px-4 py-2 text-[11.5px] font-medium text-white/60 sm:grid sm:grid-cols-[minmax(0,1.15fr)_minmax(0,1.25fr)_minmax(0,0.9fr)_86px] sm:items-center sm:gap-3">
            <span>Method</span>
            <span className="truncate">
              Direct · <span className="font-mono text-white/75">{BLOOD_DIRECT_HOST}</span>
            </span>
            <span className="truncate">{activeLabel}</span>
            <span className="text-right">Delta</span>
          </div>

          {/* Live 6-Row Results List */}
          <ul className="divide-y divide-white/[0.07]">
        {BENCHMARK_CASES.map((item, idx) => {
          const row = partialRows[item.id] ?? null;
          const bloodSide = row?.blood ?? null;
          const compSide = row?.competitor ?? null;
          const isActive = running && phase === "racing" && activeIndex === idx;
          const isBloodPending = isActive && bloodSide === null;
          const isCompPending = isActive && compSide === null;
          const delta = renderDelta(row, isActive);

          const bloodWon =
            bloodSide !== null &&
            bloodSide.ok &&
            compSide !== null &&
            (!compSide.ok || (row?.speedup !== null && row !== null && row.speedup >= 1));
          const bloodRpcCalls =
            bloodSide && typeof bloodSide.bloodRpcCalls === "number"
              ? bloodSide.bloodRpcCalls
              : null;
          const bloodSrvText =
            bloodSide?.serverLatencyMs !== null && bloodSide?.serverLatencyMs !== undefined
              ? `${formatServerMs(bloodSide.serverLatencyMs)} ms srv`
              : null;
          const bloodEdgeColo = bloodSide?.edgeColo?.trim() || null;
          const bloodEdgeCache = bloodSide?.edgeCache?.trim() || null;
          const bloodOriginText =
            bloodSide?.originLatencyMs !== null && bloodSide?.originLatencyMs !== undefined
              ? `${formatServerMs(bloodSide.originLatencyMs)} ms origin`
              : null;
          const bloodTitle = bloodSide
            ? [
                `Browser RTT: ${bloodSide.ms} ms`,
                bloodEdgeColo
                  ? bloodEdgeCache
                    ? `Edge: ${bloodEdgeColo} (${bloodEdgeCache})`
                    : `Edge: ${bloodEdgeColo}`
                  : null,
                bloodOriginText ? `Origin RTT: ${bloodOriginText}` : null,
                bloodSrvText ? `Server execution: ${bloodSrvText}` : null,
              ]
                .filter(Boolean)
                .join(" · ")
            : "";
          const mobileBloodMeta = bloodSide
            ? [
                bloodEdgeColo ? `${bloodEdgeColo} edge` : null,
                bloodSrvText,
                bloodSide.bloodSource ?? "blood-rpc",
              ]
                .filter(Boolean)
                .join(" · ")
            : "";
          const compError =
            compSide && !compSide.ok ? formatCompetitorError(compSide) : null;

          const methodTitle = item.competitorMethod
            ? `${item.method} (competitor calls ${item.competitorMethod})`
            : item.method;
          const detailLine =
            bloodSide?.ok && bloodSide.summary
              ? `${item.detail} · ${bloodSide.summary}`
              : item.detail;

          return (
            <li
              key={item.id}
              className={`px-4 py-3 transition-colors hover:bg-blood/[0.05] sm:grid sm:grid-cols-[minmax(0,1.15fr)_minmax(0,1.25fr)_minmax(0,0.9fr)_86px] sm:items-center sm:gap-3 sm:py-2.5 ${
                isActive ? "border-l-2 border-l-blood bg-blood/[0.045] pl-[14px]" : ""
              }`}
            >
              {/* Mobile Top Line + Desktop Col 1: Method & Detail */}
              <div className="min-w-0">
                <div className="flex items-baseline justify-between gap-2 sm:block">
                  <span
                    title={methodTitle}
                    className="block min-w-0 truncate font-mono text-[12.5px] font-semibold text-bone"
                  >
                    {item.method}
                  </span>
                  <span
                    className={`shrink-0 whitespace-nowrap font-mono text-[11.5px] tabular-nums sm:hidden ${delta.tone}`}
                  >
                    {delta.text}
                  </span>
                </div>
                <p title={detailLine} className="mt-0.5 truncate text-[11.5px] text-white/55">
                  {detailLine}
                </p>
              </div>

              {/* Desktop Col 2: Blood Side (streams immediately upon Blood completion) */}
              <div className="hidden min-w-0 sm:block">
                {!bloodSide ? (
                  <span
                    className={`font-mono text-[12px] ${
                      isBloodPending ? "text-accent" : "text-white/40"
                    }`}
                  >
                    {isBloodPending ? "Racing…" : "—"}
                  </span>
                ) : bloodSide.ok ? (
                  <div>
                    <div
                      title={bloodTitle}
                      className="flex min-w-0 items-baseline justify-between gap-2 font-mono tabular-nums"
                    >
                      <span className="flex min-w-0 items-baseline gap-1.5">
                        <span className="shrink-0 text-[12.5px] font-bold text-bone">
                          {bloodSide.ms} ms
                        </span>
                        {bloodEdgeColo && (
                          <span className="shrink-0 text-[10.5px] text-white/60">
                            · {bloodEdgeColo} edge
                          </span>
                        )}
                        {bloodSrvText && (
                          <span className="shrink-0 text-[10.5px] text-white/50">
                            · {bloodSrvText}
                          </span>
                        )}
                      </span>
                      <span className="flex min-w-0 items-baseline gap-1.5 text-[11px]">
                        <span className="truncate text-white/55">
                          {bloodSide.bloodSource ?? "blood-rpc"}
                        </span>
                        {bloodRpcCalls !== null && (
                          <span
                            className={`shrink-0 font-semibold ${
                              bloodRpcCalls === 0 ? "text-up" : "text-[#fbbf24]"
                            }`}
                          >
                            {bloodRpcCalls} RPC
                          </span>
                        )}
                      </span>
                    </div>
                    <div className="mt-1.5 h-[4px] w-full overflow-hidden rounded-[2px] bg-white/[0.06]">
                      <div
                        style={{ width: `${barWidthPct(bloodSide.ms, scaleMaxMs)}%` }}
                        className={`h-full rounded-[2px] transition-[width,background-color] duration-300 ease-out ${
                          bloodWon ? "bg-up/85" : "bg-blood"
                        }`}
                      />
                    </div>
                  </div>
                ) : (
                  <div className="min-w-0">
                    <span
                      title={bloodSide.error ?? "Failed"}
                      className="block truncate font-mono text-[12px] font-medium text-down"
                    >
                      {bloodSide.error ?? "Failed"}
                    </span>
                    <span className="mt-0.5 block font-mono text-[10.5px] tabular-nums text-white/45">
                      {bloodSide.ms} ms
                    </span>
                  </div>
                )}
              </div>

              {/* Desktop Col 3: Competitor Side (streams independently of Blood) */}
              <div className="hidden min-w-0 sm:block">
                {!compSide ? (
                  <span
                    className={`font-mono text-[12px] ${
                      isCompPending ? "text-accent" : "text-white/40"
                    }`}
                  >
                    {isCompPending ? "Racing…" : "—"}
                  </span>
                ) : compSide.ok ? (
                  <div>
                    <div
                      title={
                        compSide.summary
                          ? `${compSide.ms}ms · ${compSide.summary}`
                          : `${compSide.ms}ms`
                      }
                      className="flex items-baseline justify-between gap-2 font-mono tabular-nums"
                    >
                      <span className="text-[12.5px] font-semibold text-white/80">
                        {compSide.ms} ms
                      </span>
                    </div>
                    <div className="mt-1.5 h-[4px] w-full overflow-hidden rounded-[2px] bg-white/[0.06]">
                      <div
                        style={{ width: `${barWidthPct(compSide.ms, scaleMaxMs)}%` }}
                        className="h-full rounded-[2px] bg-white/30 transition-[width] duration-300 ease-out"
                      />
                    </div>
                  </div>
                ) : (
                  <div className="min-w-0">
                    <span
                      title={compSide.error ?? "Failed"}
                      className={`block truncate font-mono text-[12px] font-semibold ${
                        compError?.tone ?? "text-down"
                      }`}
                    >
                      {compError?.text ?? "Failed"}
                    </span>
                    <span className="mt-0.5 block font-mono text-[10.5px] tabular-nums text-white/45">
                      {compSide.httpStatus
                        ? `HTTP ${compSide.httpStatus} · ${compSide.ms} ms`
                        : `${compSide.ms} ms`}
                    </span>
                  </div>
                )}
              </div>

              {/* Desktop Col 4: Speedup / Survival Delta */}
              <div className="hidden text-right font-mono text-[12px] tabular-nums sm:block">
                <span className={`whitespace-nowrap ${delta.tone}`}>{delta.text}</span>
              </div>

              {/* Mobile Stacked 2nd Line (streams each side as soon as it resolves) */}
              {(bloodSide !== null || compSide !== null) && (
                <div className="mt-2 grid grid-cols-2 gap-3 sm:hidden">
                  {/* Mobile Blood Cell */}
                  <div className="min-w-0">
                    <div className="flex items-baseline justify-between gap-1 font-mono text-[11.5px] tabular-nums">
                      <span className="text-white/55">Blood</span>
                      {!bloodSide ? (
                        <span className="text-accent">Racing…</span>
                      ) : bloodSide.ok ? (
                        <span className="font-bold text-bone">{bloodSide.ms} ms</span>
                      ) : (
                        <span className="truncate font-semibold text-down">Failed</span>
                      )}
                    </div>
                    {!bloodSide ? (
                      <p className="mt-1 font-mono text-[10.5px] text-white/45">
                        {isBloodPending ? "In flight…" : "—"}
                      </p>
                    ) : bloodSide.ok ? (
                      <>
                        <div className="mt-1 h-[4px] w-full overflow-hidden rounded-[2px] bg-white/[0.06]">
                          <div
                            style={{ width: `${barWidthPct(bloodSide.ms, scaleMaxMs)}%` }}
                            className={`h-full rounded-[2px] transition-[width,background-color] duration-300 ease-out ${
                              bloodWon ? "bg-up/85" : "bg-blood"
                            }`}
                          />
                        </div>
                        <div className="mt-1 flex items-baseline justify-between gap-1 font-mono text-[10.5px]">
                          <span className="truncate text-white/50">{mobileBloodMeta}</span>
                          {bloodRpcCalls !== null && (
                            <span
                              className={`shrink-0 font-semibold ${
                                bloodRpcCalls === 0 ? "text-up" : "text-[#fbbf24]"
                              }`}
                            >
                              {bloodRpcCalls} RPC
                            </span>
                          )}
                        </div>
                      </>
                    ) : (
                      <p className="mt-1 truncate font-mono text-[10.5px] text-down">
                        {bloodSide.error ?? "Failed"}
                      </p>
                    )}
                  </div>

                  {/* Mobile Competitor Cell */}
                  <div className="min-w-0">
                    <div className="flex items-baseline justify-between gap-1 font-mono text-[11.5px] tabular-nums">
                      <span className="truncate text-white/55">{activeLabel}</span>
                      {!compSide ? (
                        <span className="shrink-0 text-accent">
                          {isCompPending ? "Racing…" : "—"}
                        </span>
                      ) : (
                        compSide.ok && (
                          <span className="shrink-0 font-semibold text-white/80">
                            {compSide.ms} ms
                          </span>
                        )
                      )}
                    </div>
                    {!compSide ? (
                      <p className="mt-1 font-mono text-[10.5px] text-white/45">
                        {isCompPending ? "In flight…" : "—"}
                      </p>
                    ) : compSide.ok ? (
                      <div className="mt-1 h-[4px] w-full overflow-hidden rounded-[2px] bg-white/[0.06]">
                        <div
                          style={{ width: `${barWidthPct(compSide.ms, scaleMaxMs)}%` }}
                          className="h-full rounded-[2px] bg-white/30 transition-[width] duration-300 ease-out"
                        />
                      </div>
                    ) : (
                      <p
                        title={compSide.error ?? "Failed"}
                        className={`mt-1 truncate font-mono text-[11px] font-semibold ${
                          compError?.tone ?? "text-down"
                        }`}
                      >
                        {compError?.text ?? "Failed"}
                      </p>
                    )}
                  </div>
                </div>
              )}
            </li>
          );
        })}
          </ul>
        </>
      )}

      {/* Honest Methodology Footer */}
      <div className="border-t border-white/10 bg-white/[0.02] px-4 py-2 text-[11.5px] leading-relaxed text-white/55">
        Both endpoints receive one untimed{" "}
        <span className="font-mono text-white/75">getHealth</span> keep-alive warm-up ping, then
        each method fires simultaneously from your browser to{" "}
        <span className="font-mono text-white/75">{BLOOD_DIRECT_HOST}</span>
        {detectedEdgeColo
          ? ` (${detectedEdgeColo} Anycast Edge → Amsterdam origin)`
          : " (direct single-hop Amsterdam bare metal)"}{" "}
        and the selected target. Summary averages compare only shared calls where both endpoints
        succeed;{" "}
        <span className="font-mono text-white/75">X-Blood-Source</span>,{" "}
        <span className="font-mono text-white/75">X-Blood-Rpc-Calls</span>,
        {detectedEdgeColo ? (
          <>
            {" "}
            <span className="font-mono text-white/75">X-Blood-Latency-Ms</span>, and{" "}
            <span className="font-mono text-white/75">X-Blood-Edge-Colo</span>
          </>
        ) : (
          <>
            {" "}
            and <span className="font-mono text-white/75">X-Blood-Latency-Ms</span>
          </>
        )}{" "}
        are read live from response headers.
      </div>
      </ExplorerSection>
    </div>
  );
}
