"use client";

import {
  ArrowClockwise,
  Check,
  Copy,
  DownloadSimple,
  Play,
  Stop,
} from "@phosphor-icons/react";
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
const PROOF_CARD_WIDTH = 1200;
const PROOF_CARD_HEIGHT = 675;
const PROOF_CARD_SCALE = 2;
const PROOF_PNG_FILENAME = "blood-rpc-benchmark.png";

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

function redactCompetitorHost(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "Custom RPC";

  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    try {
      return new URL(trimmed).hostname || "Custom RPC";
    } catch {
      return "Custom RPC";
    }
  }

  if (/^[a-z0-9.-]+\.[a-z]{2,}(?::\d+)?[/?#]/i.test(trimmed)) {
    try {
      return new URL(`https://${trimmed}`).hostname || "Custom RPC";
    } catch {
      return "Custom RPC";
    }
  }

  const cleaned = trimmed
    .replace(/https?:\/\/[^\s"'<>)]+/gi, (match) => {
      try {
        return new URL(match).hostname;
      } catch {
        return "Custom RPC";
      }
    })
    .replace(/(api[-_]?key|auth|token|secret|key|password)\s*[:=]\s*[^\s&"'<>)]+/gi, "")
    .replace(/\?[^\s"'<>)]+/g, "")
    .replace(/\s+/g, " ")
    .trim();

  return cleaned || "Custom RPC";
}

function computeMedianMs(values: readonly number[]): number | null {
  const valid = values
    .filter((v) => Number.isFinite(v) && v >= 0)
    .sort((a, b) => a - b);
  if (valid.length === 0) return null;
  const mid = Math.floor(valid.length / 2);
  const raw =
    valid.length % 2 === 1 ? valid[mid] : (valid[mid - 1] + valid[mid]) / 2;
  return Math.round(raw * 10) / 10;
}

function formatMsReadout(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "—";
  const rounded = Math.round(ms * 10) / 10;
  return Number.isInteger(rounded) ? `${rounded} ms` : `${rounded.toFixed(1)} ms`;
}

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

function drawBloodDropGlyph(ctx: CanvasRenderingContext2D, x: number, y: number, px = 2): void {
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

function renderBenchmarkProofCanvas(opts: {
  rows: readonly BenchmarkRowResult[];
  competitorLabel: string;
  edgeColo: string | null;
  competitorFailureHeadline: string | null;
}): HTMLCanvasElement | null {
  if (typeof document === "undefined" || opts.rows.length === 0) return null;

  const canvas = document.createElement("canvas");
  canvas.width = PROOF_CARD_WIDTH * PROOF_CARD_SCALE;
  canvas.height = PROOF_CARD_HEIGHT * PROOF_CARD_SCALE;

  const ctx = canvas.getContext("2d");
  if (!ctx) return null;

  ctx.scale(PROOF_CARD_SCALE, PROOF_CARD_SCALE);
  ctx.textBaseline = "alphabetic";

  const fonts = resolveProofFonts();
  const safeCompetitor = redactCompetitorHost(opts.competitorLabel);
  const rows = opts.rows;
  const summary = computeBenchmarkSummary(rows);

  const sharedRows = rows.filter((r) => r.blood.ok && r.competitor.ok);
  const bloodMedianSource =
    sharedRows.length > 0
      ? sharedRows.map((r) => r.blood.ms)
      : rows.filter((r) => r.blood.ok).map((r) => r.blood.ms);
  const peerMedianSource =
    sharedRows.length > 0
      ? sharedRows.map((r) => r.competitor.ms)
      : rows.filter((r) => r.competitor.ok).map((r) => r.competitor.ms);

  const bloodMedianMs = computeMedianMs(bloodMedianSource);
  const peerMedianMs = computeMedianMs(peerMedianSource);
  const serverLatencies = rows
    .map((r) => r.blood.serverLatencyMs)
    .filter((v): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0);
  const bloodMedianSrvMs = computeMedianMs(serverLatencies);

  let chartMaxMs = 50;
  for (const row of rows) {
    if (row.blood.ok && row.blood.ms > chartMaxMs) chartMaxMs = row.blood.ms;
    if (row.competitor.ok && row.competitor.ms > chartMaxMs) chartMaxMs = row.competitor.ms;
  }

  // 1. Obsidian ground + restrained top-left crimson wash + top crimson rule
  ctx.fillStyle = PROOF_PALETTE.bg;
  ctx.fillRect(0, 0, PROOF_CARD_WIDTH, PROOF_CARD_HEIGHT);

  const wash = ctx.createRadialGradient(0, 0, 0, 0, 0, 520);
  wash.addColorStop(0, "rgba(211, 32, 43, 0.14)");
  wash.addColorStop(0.55, "rgba(211, 32, 43, 0.04)");
  wash.addColorStop(1, "rgba(5, 5, 5, 0)");
  ctx.fillStyle = wash;
  ctx.fillRect(0, 0, PROOF_CARD_WIDTH, 320);

  ctx.fillStyle = PROOF_PALETTE.crimson;
  ctx.fillRect(0, 0, PROOF_CARD_WIDTH, 4);

  const padX = 48;
  const contentW = PROOF_CARD_WIDTH - padX * 2;
  const rightEdge = PROOF_CARD_WIDTH - padX;

  // 2. Header band
  drawBloodDropGlyph(ctx, padX, 34, 2);

  ctx.textAlign = "left";
  ctx.font = `700 12px ${fonts.mono}`;
  ctx.fillStyle = PROOF_PALETTE.accent;
  ctx.fillText("BLOOD CLIENT", padX + 18, 46);
  const brandW = ctx.measureText("BLOOD CLIENT").width;

  ctx.font = `500 11.5px ${fonts.mono}`;
  ctx.fillStyle = PROOF_PALETTE.muted;
  ctx.fillText("  ·  LIVE BROWSER-MEASURED RPC BENCHMARK", padX + 18 + brandW, 46);

  ctx.font = `700 30px ${fonts.display}`;
  ctx.fillStyle = PROOF_PALETTE.bone;
  const headline = truncateCanvasText(ctx, `Blood RPC vs ${safeCompetitor}`, 720);
  ctx.fillText(headline, padX, 88);

  ctx.textAlign = "right";
  ctx.font = `600 12.5px ${fonts.mono}`;
  ctx.fillStyle = "rgba(247, 244, 243, 0.80)";
  const routeLine = opts.edgeColo
    ? `Direct · ${BLOOD_DIRECT_HOST} · ${opts.edgeColo} Edge`
    : `Direct · ${BLOOD_DIRECT_HOST}`;
  ctx.fillText(truncateCanvasText(ctx, routeLine, 370), rightEdge, 50);

  ctx.font = `500 11.5px ${fonts.mono}`;
  ctx.fillStyle = PROOF_PALETTE.subtle;
  ctx.fillText(
    `${formatUtcTimestamp(new Date())} · ${rows.length} live ${rows.length === 1 ? "call" : "calls"}`,
    rightEdge,
    74,
  );

  // 3. Three-column hairline KPI strip
  const kpiY = 114;
  const kpiH = 104;
  const colW = contentW / 3;

  ctx.fillStyle = PROOF_PALETTE.panel;
  ctx.fillRect(padX, kpiY, contentW, kpiH);
  ctx.strokeStyle = PROOF_PALETTE.border;
  ctx.lineWidth = 1;
  ctx.strokeRect(padX + 0.5, kpiY + 0.5, contentW - 1, kpiH - 1);

  // Crimson top rule over Blood RPC cell
  ctx.fillStyle = PROOF_PALETTE.crimson;
  ctx.fillRect(padX, kpiY, colW, 2);

  // Vertical column dividers
  ctx.fillStyle = PROOF_PALETTE.border;
  ctx.fillRect(padX + colW, kpiY, 1, kpiH);
  ctx.fillRect(padX + colW * 2, kpiY, 1, kpiH);

  // KPI 1: Blood RPC Median
  const col1X = padX + 20;
  ctx.textAlign = "left";
  ctx.font = `600 11px ${fonts.mono}`;
  ctx.fillStyle = PROOF_PALETTE.muted;
  ctx.fillText("BLOOD RPC MEDIAN", col1X, kpiY + 26);

  ctx.textAlign = "right";
  ctx.font = `700 11px ${fonts.mono}`;
  ctx.fillStyle =
    summary.bloodTotalExternalRpcCalls === 0 ? PROOF_PALETTE.up : PROOF_PALETTE.warn;
  ctx.fillText(
    `${summary.bloodTotalExternalRpcCalls} EXTERNAL RPC`,
    padX + colW - 20,
    kpiY + 26,
  );

  ctx.textAlign = "left";
  ctx.font = `700 32px ${fonts.mono}`;
  ctx.fillStyle = bloodMedianMs !== null ? PROOF_PALETTE.bone : PROOF_PALETTE.down;
  ctx.fillText(
    bloodMedianMs !== null ? formatMsReadout(bloodMedianMs) : "Failed",
    col1X,
    kpiY + 68,
  );

  ctx.font = `500 11.5px ${fonts.mono}`;
  ctx.fillStyle = PROOF_PALETTE.muted;
  const bloodSub = [
    bloodMedianSrvMs !== null ? `srv ${formatServerMs(bloodMedianSrvMs)} ms` : null,
    summary.bloodAvgMs !== null ? `avg ${summary.bloodAvgMs} ms` : null,
    `${summary.bloodOkCount}/${rows.length} ok`,
  ]
    .filter(Boolean)
    .join(" · ");
  ctx.fillText(truncateCanvasText(ctx, bloodSub, colW - 40), col1X, kpiY + 91);

  // KPI 2: Competitor Median
  const col2X = padX + colW + 20;
  ctx.textAlign = "left";
  ctx.font = `600 11px ${fonts.mono}`;
  ctx.fillStyle = PROOF_PALETTE.muted;
  ctx.fillText(
    truncateCanvasText(ctx, `${safeCompetitor.toUpperCase()} MEDIAN`, colW - 40),
    col2X,
    kpiY + 26,
  );

  const peerHeadline =
    peerMedianMs !== null
      ? formatMsReadout(peerMedianMs)
      : (opts.competitorFailureHeadline ?? "Failed");
  ctx.font = peerMedianMs !== null ? `700 32px ${fonts.mono}` : `700 22px ${fonts.mono}`;
  ctx.fillStyle =
    peerMedianMs !== null
      ? "rgba(247, 244, 243, 0.88)"
      : peerHeadline.includes("429")
        ? PROOF_PALETTE.warn
        : PROOF_PALETTE.down;
  ctx.fillText(truncateCanvasText(ctx, peerHeadline, colW - 40), col2X, kpiY + 68);

  ctx.font = `500 11.5px ${fonts.mono}`;
  ctx.fillStyle = PROOF_PALETTE.muted;
  const peerSub =
    peerMedianMs !== null
      ? [
          summary.peerAvgMs !== null ? `avg ${summary.peerAvgMs} ms` : null,
          `${summary.peerOkCount}/${rows.length} ok`,
        ]
          .filter(Boolean)
          .join(" · ")
      : `${summary.peerOkCount}/${rows.length} ok · ${rows.length - summary.peerOkCount} failed`;
  ctx.fillText(truncateCanvasText(ctx, peerSub, colW - 40), col2X, kpiY + 91);

  // KPI 3: Win Multiplier / Result
  const col3X = padX + colW * 2 + 20;
  let winHeadline = "—";
  let winColor: string = PROOF_PALETTE.muted;
  let winSub = `Blood ${summary.bloodOkCount}/${rows.length} vs ${safeCompetitor} ${summary.peerOkCount}/${rows.length}`;

  if (
    sharedRows.length > 0 &&
    bloodMedianMs !== null &&
    peerMedianMs !== null &&
    bloodMedianMs > 0
  ) {
    const medianRatio = peerMedianMs / bloodMedianMs;
    const medianDiff = peerMedianMs - bloodMedianMs;
    if (medianRatio >= 1.05) {
      winHeadline = `${formatRatio(medianRatio)}x faster`;
      winColor = PROOF_PALETTE.up;
    } else if (medianRatio >= 0.95) {
      winHeadline = "Parity (1.00x)";
      winColor = PROOF_PALETTE.bone;
    } else {
      winHeadline = `${formatRatio(1 / medianRatio)}x slower`;
      winColor = PROOF_PALETTE.warn;
    }
    const callsWord = sharedRows.length === 1 ? "call" : "calls";
    winSub = `${sharedRows.length} shared ${callsWord} · ${medianDiff >= 0 ? "-" : "+"}${formatMsReadout(Math.abs(medianDiff))} median`;
  } else if (summary.bloodOkCount > 0 && summary.peerOkCount === 0) {
    winColor = PROOF_PALETTE.up;
    if (rows.some((r) => r.competitor.httpStatus === 429)) {
      winHeadline = "Survived 429";
    } else if (
      rows.some((r) => r.competitor.httpStatus === 401 || r.competitor.httpStatus === 403)
    ) {
      winHeadline = "Zero auth needed";
    } else {
      winHeadline = `Blood ${summary.bloodOkCount}/${rows.length} ok`;
    }
  }

  ctx.textAlign = "left";
  ctx.font = `600 11px ${fonts.mono}`;
  ctx.fillStyle = PROOF_PALETTE.muted;
  ctx.fillText(
    sharedRows.length > 0 ? "WIN MULTIPLIER" : "BENCHMARK RESULT",
    col3X,
    kpiY + 26,
  );

  ctx.font = `700 30px ${fonts.mono}`;
  ctx.fillStyle = winColor;
  ctx.fillText(truncateCanvasText(ctx, winHeadline, colW - 40), col3X, kpiY + 68);

  ctx.font = `500 11.5px ${fonts.mono}`;
  ctx.fillStyle = PROOF_PALETTE.muted;
  ctx.fillText(truncateCanvasText(ctx, winSub, colW - 40), col3X, kpiY + 91);

  // 4. Method Breakdown Table
  const tableY = 236;
  const headerH = 34;
  const rowH = 55;
  const visibleRows = rows.slice(0, 6);
  const tableH = headerH + Math.max(visibleRows.length, 1) * rowH;

  ctx.fillStyle = PROOF_PALETTE.panel;
  ctx.fillRect(padX, tableY, contentW, tableH);
  ctx.strokeStyle = PROOF_PALETTE.border;
  ctx.lineWidth = 1;
  ctx.strokeRect(padX + 0.5, tableY + 0.5, contentW - 1, tableH - 1);

  // Table header band
  ctx.fillStyle = "rgba(255, 255, 255, 0.025)";
  ctx.fillRect(padX + 1, tableY + 1, contentW - 2, headerH - 1);
  ctx.fillStyle = PROOF_PALETTE.border;
  ctx.fillRect(padX, tableY + headerH, contentW, 1);

  const methodX = padX + 20;
  const methodW = 256;
  const bloodX = padX + 296;
  const barW = 330;
  const peerX = bloodX + barW + 28;
  const deltaRightX = rightEdge - 20;

  ctx.textAlign = "left";
  ctx.font = `600 11px ${fonts.mono}`;
  ctx.fillStyle = PROOF_PALETTE.muted;
  ctx.fillText("METHOD", methodX, tableY + 21);
  ctx.fillText("BLOOD RPC (RTT · SRV)", bloodX, tableY + 21);
  ctx.fillText(
    truncateCanvasText(ctx, `${safeCompetitor.toUpperCase()} (RTT)`, barW),
    peerX,
    tableY + 21,
  );
  ctx.textAlign = "right";
  ctx.fillText("DELTA", deltaRightX, tableY + 21);

  visibleRows.forEach((row, idx) => {
    const rowTop = tableY + headerH + idx * rowH;

    if (idx % 2 === 1) {
      ctx.fillStyle = "rgba(255, 255, 255, 0.012)";
      ctx.fillRect(padX + 1, rowTop, contentW - 2, rowH);
    }
    if (idx > 0) {
      ctx.fillStyle = PROOF_PALETTE.divider;
      ctx.fillRect(padX + 1, rowTop, contentW - 2, 1);
    }

    // Col 1: Method + detail
    ctx.textAlign = "left";
    ctx.font = `600 13.5px ${fonts.mono}`;
    ctx.fillStyle = PROOF_PALETTE.bone;
    ctx.fillText(truncateCanvasText(ctx, row.method, methodW), methodX, rowTop + 23);

    ctx.font = `400 11px ${fonts.sans}`;
    ctx.fillStyle = PROOF_PALETTE.subtle;
    ctx.fillText(truncateCanvasText(ctx, row.detail, methodW), methodX, rowTop + 41);

    // Col 2: Blood RTT, server ms, source / RPC calls, crimson bar
    if (row.blood.ok) {
      ctx.textAlign = "left";
      ctx.font = `700 13px ${fonts.mono}`;
      ctx.fillStyle = PROOF_PALETTE.bone;
      const msText = `${row.blood.ms} ms`;
      ctx.fillText(msText, bloodX, rowTop + 23);
      const msW = ctx.measureText(msText).width;

      if (
        row.blood.serverLatencyMs !== null &&
        row.blood.serverLatencyMs !== undefined &&
        Number.isFinite(row.blood.serverLatencyMs)
      ) {
        ctx.font = `500 11px ${fonts.mono}`;
        ctx.fillStyle = PROOF_PALETTE.muted;
        ctx.fillText(` · ${formatServerMs(row.blood.serverLatencyMs)} ms srv`, bloodX + msW, rowTop + 23);
      }

      const rpcCalls =
        typeof row.blood.bloodRpcCalls === "number" && Number.isFinite(row.blood.bloodRpcCalls)
          ? row.blood.bloodRpcCalls
          : null;
      ctx.textAlign = "right";
      ctx.font = `600 10.5px ${fonts.mono}`;
      if (rpcCalls !== null) {
        const rpcLabel = `${rpcCalls} RPC`;
        ctx.fillStyle = rpcCalls === 0 ? PROOF_PALETTE.up : PROOF_PALETTE.warn;
        ctx.fillText(rpcLabel, bloodX + barW, rowTop + 23);
        const rpcW = ctx.measureText(rpcLabel).width;
        const srcText = `${row.blood.bloodSource ?? "blood-rpc"} · `;
        ctx.font = `500 10.5px ${fonts.mono}`;
        ctx.fillStyle = PROOF_PALETTE.subtle;
        ctx.fillText(
          truncateCanvasText(ctx, srcText, 130),
          bloodX + barW - rpcW,
          rowTop + 23,
        );
      } else {
        ctx.font = `500 10.5px ${fonts.mono}`;
        ctx.fillStyle = PROOF_PALETTE.subtle;
        ctx.fillText(
          truncateCanvasText(ctx, row.blood.bloodSource ?? "blood-rpc", 140),
          bloodX + barW,
          rowTop + 23,
        );
      }

      // Proportional tabular bar (identical scale to competitor column)
      ctx.fillStyle = PROOF_PALETTE.track;
      ctx.fillRect(bloodX, rowTop + 34, barW, 7);
      const fillW = Math.max(8, Math.min(barW, Math.round((row.blood.ms / chartMaxMs) * barW)));
      ctx.fillStyle = PROOF_PALETTE.crimson;
      ctx.fillRect(bloodX, rowTop + 34, fillW, 7);
    } else {
      ctx.textAlign = "left";
      ctx.font = `600 12.5px ${fonts.mono}`;
      ctx.fillStyle = PROOF_PALETTE.down;
      ctx.fillText(
        truncateCanvasText(ctx, row.blood.error ?? "Failed", barW),
        bloodX,
        rowTop + 23,
      );
      ctx.font = `500 11px ${fonts.mono}`;
      ctx.fillStyle = PROOF_PALETTE.subtle;
      ctx.fillText(`${row.blood.ms} ms`, bloodX, rowTop + 41);
    }

    // Col 3: Competitor RTT + bar (or honest HTTP error)
    if (row.competitor.ok) {
      ctx.textAlign = "left";
      ctx.font = `600 13px ${fonts.mono}`;
      ctx.fillStyle = "rgba(247, 244, 243, 0.85)";
      ctx.fillText(`${row.competitor.ms} ms`, peerX, rowTop + 23);

      ctx.fillStyle = PROOF_PALETTE.track;
      ctx.fillRect(peerX, rowTop + 34, barW, 7);
      const fillW = Math.max(
        8,
        Math.min(barW, Math.round((row.competitor.ms / chartMaxMs) * barW)),
      );
      ctx.fillStyle = PROOF_PALETTE.peerBar;
      ctx.fillRect(peerX, rowTop + 34, fillW, 7);
    } else {
      const compErr = formatCompetitorError(row.competitor);
      ctx.textAlign = "left";
      ctx.font = `600 12.5px ${fonts.mono}`;
      ctx.fillStyle = compErr.tone.includes("fbbf24") ? PROOF_PALETTE.warn : PROOF_PALETTE.down;
      ctx.fillText(truncateCanvasText(ctx, compErr.text, barW), peerX, rowTop + 23);

      ctx.font = `500 11px ${fonts.mono}`;
      ctx.fillStyle = PROOF_PALETTE.subtle;
      const errMeta = row.competitor.httpStatus
        ? `HTTP ${row.competitor.httpStatus} · ${row.competitor.ms} ms`
        : `${row.competitor.ms} ms`;
      ctx.fillText(errMeta, peerX, rowTop + 41);
    }

    // Col 4: Delta
    const delta = renderDelta(row, false);
    ctx.textAlign = "right";
    ctx.font = `700 13px ${fonts.mono}`;
    ctx.fillStyle = delta.tone.includes("text-up")
      ? PROOF_PALETTE.up
      : delta.tone.includes("fbbf24")
        ? PROOF_PALETTE.warn
        : delta.tone.includes("text-down")
          ? PROOF_PALETTE.down
          : "rgba(247, 244, 243, 0.72)";
    ctx.fillText(delta.text, deltaRightX, rowTop + 32);
  });

  // 5. Footer bar
  const footerY = 642;
  ctx.textAlign = "left";
  ctx.font = `500 11.5px ${fonts.mono}`;
  ctx.fillStyle = PROOF_PALETTE.subtle;
  ctx.fillText(
    `Equal 1-ping getHealth keep-alive warm-up · Live browser RTT · ${summary.bloodTotalExternalRpcCalls} external RPC`,
    padX,
    footerY,
  );

  const footerBrand = "bloodclient.app/rpc";
  ctx.textAlign = "right";
  ctx.font = `700 14px ${fonts.mono}`;
  ctx.fillStyle = PROOF_PALETTE.bone;
  ctx.fillText(footerBrand, rightEdge, footerY);
  const footerBrandW = ctx.measureText(footerBrand).width;

  ctx.fillStyle = PROOF_PALETTE.crimson;
  ctx.fillRect(rightEdge - footerBrandW - 18, footerY - 10, 8, 8);

  return canvas;
}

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
  const [exportedPng, setExportedPng] = useState(false);

  const abortRef = useRef<AbortController | null>(null);
  const runIdRef = useRef(0);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const exportTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const customInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      clearTimeout(copyTimerRef.current);
      clearTimeout(exportTimerRef.current);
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
    setExportedPng(false);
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
    setExportedPng(false);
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

  const handleExportPng = useCallback(() => {
    if (running || rows.length === 0) return;
    const canvas = renderBenchmarkProofCanvas({
      rows,
      competitorLabel: activeFullLabel,
      edgeColo: detectedEdgeColo,
      competitorFailureHeadline,
    });
    if (!canvas) return;

    const triggerDownload = (href: string, revoke: boolean) => {
      const link = document.createElement("a");
      link.href = href;
      link.download = PROOF_PNG_FILENAME;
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
  }, [activeFullLabel, competitorFailureHeadline, detectedEdgeColo, rows, running]);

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

            {!running && hasRows && (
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
                <span>{exportedPng ? "Exported PNG" : "Export PNG"}</span>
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
