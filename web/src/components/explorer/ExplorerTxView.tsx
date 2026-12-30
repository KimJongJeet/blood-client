"use client";

import { ArrowUpRight, CaretDown, CheckCircle, Cpu, XCircle } from "@phosphor-icons/react";
import Link from "next/link";
import type React from "react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { SolMark } from "@/components/icons/BrandIcons";
import { SpoofedTerminalMark, SpoofMaskMark, TerminalGlyph, TerminalOriginMark } from "@/components/icons/TerminalIcons";
import { Price } from "@/components/market/parts";
import {
  type ExplorerBalanceDelta,
  type ExplorerInstructionSummary,
  type ExplorerTxDetailData,
  programLabel,
} from "@/lib/explorer-read";
import { count, short } from "@/lib/format";
import { age, amount, dollars } from "@/lib/money";
import { describeTradeOrigin, maskProofShort, ORIGIN, terminalMeta } from "@/lib/trade-origin";
import {
  CopyHashButton,
  ExplorerEmpty,
  ExplorerFunderTag,
  ExplorerLoading,
  type ExplorerMetricItem,
  ExplorerMetricStrip,
  ExplorerSection,
  ExplorerShell,
  ExplorerTxKindLabel,
  ExternalSolanaLink,
} from "./ExplorerParts";

const LAMPORTS_PER_SOL = 1_000_000_000;

function formatSolAmount(value: number | null | undefined, signed = false): string {
  if (value == null || !Number.isFinite(value)) return "-";
  if (value === 0) return "0";
  const abs = Math.abs(value);
  const prefix = value < 0 ? "-" : signed ? "+" : "";
  if (abs < 0.000001) return `${prefix}${abs.toFixed(9).replace(/0+$/, "").replace(/\.$/, "")}`;
  if (abs < 0.001) return `${prefix}${Number(abs.toFixed(6))}`;
  if (abs < 1) return `${prefix}${Number(abs.toFixed(4))}`;
  if (abs < 1_000) return `${prefix}${Number(abs.toFixed(3))}`;
  return `${prefix}${amount(abs)}`;
}

function formatFeeSol(lamports: number | null | undefined): string {
  if (lamports == null || !Number.isFinite(lamports)) return "-";
  const sol = lamports / LAMPORTS_PER_SOL;
  if (sol === 0) return "0 SOL";
  return `${sol.toFixed(sol < 0.0001 ? 6 : 5).replace(/0+$/, "").replace(/\.$/, "")} SOL`;
}

function formatSignedTokens(value: number): string {
  if (!Number.isFinite(value) || value === 0) return "0";
  const prefix = value > 0 ? "+" : "-";
  return `${prefix}${amount(Math.abs(value))}`;
}

function formatUtcShort(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms) || ms <= 0) return "";
  try {
    return new Date(ms).toISOString().replace("T", " ").slice(0, 19) + " UTC";
  } catch {
    return "";
  }
}

function formatRelativeAge(ms: number | null | undefined, now: number | null): string {
  if (ms == null || !Number.isFinite(ms) || ms <= 0 || now == null) return "-";
  const diffSec = Math.max(0, (now - ms) / 1000);
  return `${age(diffSec)} ago`;
}

function sourceLabel(source: ExplorerTxDetailData["source"]): string {
  if (source === "blood") return "Zero-RPC Blood SVM";
  if (source === "blood+rpc") return "Blood SVM + RPC";
  return "RPC Fallback";
}

function logLineTone(line: string): string {
  if (/\bfailed\b|\berror\b|\bpanicked\b/i.test(line)) return "text-down";
  if (/\bsuccess\b/i.test(line)) return "text-up";
  if (/^Program\s+[1-9A-HJ-NP-Za-km-z]{32,44}\s+invoke/i.test(line)) return "text-bone font-medium";
  if (/^Program log:/i.test(line)) return "text-white/80";
  if (/^Program data:/i.test(line)) return "text-white/50";
  return "text-white/60";
}

export function ExplorerTxView({ sig }: { sig: string }): React.JSX.Element {
  const [data, setData] = useState<ExplorerTxDetailData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [now, setNow] = useState<number | null>(null);
  const [logsOpen, setLogsOpen] = useState(false);
  const [reloadNonce, setReloadNonce] = useState(0);

  useEffect(() => {
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 5_000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(null);

    fetch(`/api/explorer/tx/${encodeURIComponent(sig)}`, {
      signal: controller.signal,
      cache: "no-store",
    })
      .then(async (res) => {
        if (!res.ok) {
          let message =
            res.status === 404
              ? "Transaction not found in Blood SVM's live window or Solana RPC."
              : `Unable to load transaction (${res.status}).`;
          try {
            const body = (await res.json()) as { error?: string };
            if (body?.error) message = body.error;
          } catch {
            // Keep default message
          }
          throw new Error(message);
        }
        return (await res.json()) as ExplorerTxDetailData;
      })
      .then((payload) => {
        setData(payload);
        setLoading(false);
        setLogsOpen(payload.logs.length > 0 && payload.logs.length <= 12);
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        setError(err instanceof Error ? err.message : "Failed to load transaction.");
        setLoading(false);
      });

    return () => controller.abort();
  }, [sig, reloadNonce]);

  const handleRetry = useCallback(() => {
    setReloadNonce((n) => n + 1);
  }, []);

  const originDesc = useMemo(
    () => (data ? describeTradeOrigin(data.origin, data.masked, data.maskKind) : null),
    [data],
  );

  const summaryItems = useMemo<ExplorerMetricItem[]>(() => {
    if (!data) return [];

    const primaryProgramText =
      data.programName ?? (data.program ? programLabel(data.program) ?? short(data.program, 4) : null);

    return [
      {
        label: "Slot",
        value:
          data.slot != null ? (
            <Link href={`/explorer/block/${data.slot}`} className="transition-colors hover:text-accent hover:underline">
              {count(data.slot)}
            </Link>
          ) : (
            "-"
          ),
        sub:
          data.accountCount != null || data.ixCount != null
            ? [
                data.accountCount != null ? `${count(data.accountCount)} accounts` : null,
                data.ixCount != null ? `${count(data.ixCount)} ix` : null,
              ]
                .filter(Boolean)
                .join(" · ")
            : undefined,
      },
      {
        label: "Time",
        value: formatRelativeAge(data.at, now),
        sub: formatUtcShort(data.at) || undefined,
        title: formatUtcShort(data.at) || undefined,
      },
      {
        label: "Signer",
        value: data.signer ? (
          <Link
            href={`/explorer/address/${data.signer}`}
            title={data.signer}
            className="font-mono text-[16px] font-semibold tracking-tight transition-colors hover:text-accent hover:underline sm:text-[17px]"
          >
            {short(data.signer, 5)}
          </Link>
        ) : (
          "-"
        ),
        sub: data.funder ? (
          <span className="inline-flex max-w-full items-baseline gap-1">
            <span className="shrink-0 text-white/45">Funded by</span>
            <ExplorerFunderTag
              address={data.funder}
              label={data.funderLabel}
              shortEnds={4}
              className="text-[11.5px]"
            />
          </span>
        ) : undefined,
      },
      {
        label: "Terminal",
        value: originDesc ? (
          <span className="inline-flex max-w-full items-center gap-1.5 text-[16px] sm:text-[18px]">
            {originDesc.isMasked ? (
              <>
                <SpoofMaskMark size={17} animate />
                <TerminalGlyph code={originDesc.real.code} masked size={17} />
              </>
            ) : (
              <TerminalOriginMark
                origin={data.origin}
                masked={data.masked}
                maskKind={data.maskKind}
                size={17}
              />
            )}
            <span className="truncate" style={{ color: originDesc.real.color }}>
              {originDesc.real.name}
            </span>
          </span>
        ) : (
          <span className="text-white/50">Direct</span>
        ),
        sub: originDesc ? (
          originDesc.isMasked && originDesc.masked ? (
            <span className="inline-flex max-w-full items-center gap-1 text-[#fbbf24]">
              <SpoofedTerminalMark decoyCode={originDesc.masked.code} size={13} />
              <span className="truncate">Faking {originDesc.masked.shortName}</span>
            </span>
          ) : (
            originDesc.proof
          )
        ) : (
          "No terminal fingerprint"
        ),
      },
      {
        label: "Fee / Compute",
        value: formatFeeSol(data.fee),
        sub:
          data.units != null
            ? `${count(data.units)} CU`
            : data.fee != null
              ? `${count(data.fee)} lamports`
              : undefined,
      },
      {
        label: "Primary Program",
        value:
          data.program && primaryProgramText ? (
            <Link
              href={`/explorer/address/${data.program}`}
              title={data.program}
              className="block truncate text-[16px] transition-colors hover:text-accent hover:underline sm:text-[18px]"
            >
              {primaryProgramText}
            </Link>
          ) : (
            "-"
          ),
        sub: data.program ? (
          <span className="font-mono text-[11.5px]">{short(data.program, 5)}</span>
        ) : undefined,
      },
    ];
  }, [data, now, originDesc]);

  if (loading && !data) {
    return (
      <ExplorerShell section="Transaction">
        <ExplorerLoading label={`Loading transaction ${short(sig, 8)}…`} />
      </ExplorerShell>
    );
  }

  if (error || !data) {
    return (
      <ExplorerShell section="Transaction">
        <ExplorerSection title="Transaction Not Available">
          <ExplorerEmpty
            title="Transaction could not be loaded"
            detail={error ?? "This signature was not found in Blood SVM or Solana RPC."}
            action={
              <div className="flex flex-wrap items-center justify-center gap-3">
                <button
                  type="button"
                  onClick={handleRetry}
                  className="inline-flex h-9 items-center justify-center rounded-[9px] bg-blood px-4 text-[13px] font-semibold text-white transition-colors hover:bg-[#b51a24]"
                >
                  Retry
                </button>
                <ExternalSolanaLink kind="tx" value={sig} className="text-[13px] text-white/70" />
              </div>
            }
          />
        </ExplorerSection>
      </ExplorerShell>
    );
  }

  const isMasked = data.masked > 0 && data.masked !== data.origin;
  const realCode = data.origin === ORIGIN.NONE ? ORIGIN.CUSTOM_BOT : data.origin;
  const realMeta = terminalMeta(realCode);
  const decoyMeta = terminalMeta(data.masked);
  const hasSolChanges = data.solChanges.length > 0;
  const hasTokenChanges = data.tokenChanges.length > 0;

  return (
    <ExplorerShell section="Transaction">
      <div className="space-y-4 sm:space-y-5">
        {/* Transaction Header Card */}
        <section className="rounded-[14px] border border-white/10 bg-panel p-4 sm:p-5">
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[13px]">
            <span
              className={`inline-flex items-center gap-1.5 font-semibold ${
                data.ok ? "text-up" : "text-down"
              }`}
            >
              {data.ok ? (
                <CheckCircle size={16} weight="bold" aria-hidden />
              ) : (
                <XCircle size={16} weight="bold" aria-hidden />
              )}
              <span>{data.ok ? "Confirmed" : "Failed"}</span>
            </span>

            <span aria-hidden className="text-white/25">
              ·
            </span>

            <ExplorerTxKindLabel kind={data.kind} />

            <span className="ml-auto font-mono text-[11.5px] text-white/40">{sourceLabel(data.source)}</span>
          </div>

          <div className="mt-2.5 flex flex-wrap items-center gap-x-2 gap-y-1.5">
            <h1
              title={sig}
              className="min-w-0 font-mono text-[13px] font-medium leading-snug text-bone sm:text-[14.5px]"
            >
              <span className="sm:hidden">{short(sig, 12)}</span>
              <span className="hidden break-all sm:inline">{sig}</span>
            </h1>
            <CopyHashButton value={sig} />
            <ExternalSolanaLink kind="tx" value={sig} className="ml-0.5" />
            <Link
              href={`/trace/${sig}`}
              className="ml-auto inline-flex h-7 shrink-0 items-center gap-1.5 rounded-[7px] border border-blood/50 bg-blood/15 px-2.5 text-[12px] font-semibold text-bone transition-colors hover:border-blood hover:bg-blood hover:text-white"
            >
              <Cpu size={13} weight="bold" aria-hidden />
              <span>Open in sBPF Debugger</span>
            </Link>
          </div>

          {!data.ok && data.err && (
            <div className="mt-3 rounded-[8px] border border-down/30 bg-down/[0.08] px-3 py-2 font-mono text-[12px] text-down break-all">
              {data.err}
            </div>
          )}
        </section>

        {/* Anti-Masking Forensic Banner */}
        {isMasked && (
          <section
            aria-label="Anti-masking forensic verdict"
            className="rounded-[12px] border border-[#fbbf24]/45 border-l-[4px] border-l-[#fbbf24] bg-[#fbbf24]/[0.095] px-4 py-3.5"
          >
            <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
              <div className="inline-flex items-center gap-2">
                <SpoofMaskMark size={20} animate />
                <span className="text-[13px] font-semibold tracking-normal text-[#fbbf24]">
                  Masking caught
                </span>
              </div>

              <span aria-hidden className="hidden text-white/25 sm:inline">
                ·
              </span>

              <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[13.5px] font-semibold text-bone">
                <span className="inline-flex items-center gap-1.5">
                  <span className="font-normal text-white/60">Real:</span>
                  <TerminalGlyph code={realCode} masked size={16} />
                  <span style={{ color: realMeta?.color ?? "#f59e0b" }}>
                    {realMeta?.name ?? "Custom Bot"}
                  </span>
                </span>
                <span aria-hidden className="text-white/35">
                  →
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <span className="font-normal text-white/60">Faking:</span>
                  <SpoofedTerminalMark decoyCode={data.masked} size={16} />
                  <span className="text-[#fbbf24]">{decoyMeta?.name ?? "Unknown Terminal"}</span>
                </span>
              </div>
            </div>

            <p className="mt-2 text-[12.5px] leading-relaxed text-white/85">
              {maskProofShort(data.maskKind, decoyMeta?.shortName ?? "decoy")} — Blood SVM verified the real
              executing router and exposed the injected decoy signature on-chain.
            </p>
          </section>
        )}

        {/* Trade / Execution Summary Strip */}
        <ExplorerMetricStrip items={summaryItems} />

        {/* Swap / Coin Trade Card (when mint is present) */}
        {data.mint && (
          <ExplorerSection
            title="Token Execution"
            right={
              <Link
                href={`/screener/${data.mint}`}
                className="inline-flex items-center gap-1 font-semibold text-accent transition-colors hover:text-white"
              >
                <span>Open in Screener</span>
                <ArrowUpRight size={13} weight="bold" aria-hidden />
              </Link>
            }
          >
            <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5">
              <div className="flex min-w-0 flex-wrap items-baseline gap-x-2.5 gap-y-1">
                <ExplorerTxKindLabel kind={data.kind} className="text-[13.5px]" />
                <Link
                  href={`/screener/${data.mint}`}
                  className="font-display text-[20px] font-bold leading-none tracking-[-0.02em] text-bone transition-colors hover:text-accent"
                >
                  {data.symbol ?? short(data.mint, 4)}
                </Link>
                {data.name && data.name !== data.symbol && (
                  <span className="truncate text-[13.5px] text-white/55">{data.name}</span>
                )}
              </div>

              <div className="flex min-w-0 items-center gap-1.5">
                <Link
                  href={`/explorer/address/${data.mint}`}
                  title={data.mint}
                  className="truncate font-mono text-[12px] text-white/60 transition-colors hover:text-white hover:underline"
                >
                  {short(data.mint, 6)}
                </Link>
                <CopyHashButton value={data.mint} size={12} />
              </div>
            </div>

            <dl className="grid grid-cols-2 gap-px border-t border-white/10 bg-white/10 sm:grid-cols-4">
              <div className="bg-panel px-4 py-3">
                <dt className="text-[11.5px] text-white/50">SOL Amount</dt>
                <dd className="mt-1 inline-flex items-center gap-1.5 font-mono text-[14.5px] font-semibold tabular-nums text-bone">
                  <SolMark size={13} />
                  <span>{data.sol != null ? `${formatSolAmount(data.sol)} SOL` : "-"}</span>
                </dd>
              </div>
              <div className="bg-panel px-4 py-3">
                <dt className="text-[11.5px] text-white/50">USD Value</dt>
                <dd className="mt-1 font-mono text-[14.5px] font-semibold tabular-nums text-bone">
                  {dollars(data.usd)}
                </dd>
              </div>
              <div className="bg-panel px-4 py-3">
                <dt className="text-[11.5px] text-white/50">Token Amount</dt>
                <dd className="mt-1 truncate font-mono text-[14.5px] font-semibold tabular-nums text-bone">
                  {data.tokens != null ? amount(data.tokens) : "-"}
                  {data.tokens != null && data.symbol ? (
                    <span className="ml-1 text-[12px] font-normal text-white/50">{data.symbol}</span>
                  ) : null}
                </dd>
              </div>
              <div className="bg-panel px-4 py-3">
                <dt className="text-[11.5px] text-white/50">Execution Price</dt>
                <dd className="mt-1 font-mono text-[14.5px] font-semibold tabular-nums text-bone">
                  <Price of={data.priceUsd} />
                </dd>
              </div>
            </dl>
          </ExplorerSection>
        )}

        {/* SOL Balance Changes & Token Balance Changes */}
        {hasSolChanges || hasTokenChanges ? (
          <div className={`grid gap-4 ${hasSolChanges && hasTokenChanges ? "lg:grid-cols-2" : "grid-cols-1"}`}>
            {hasSolChanges && (
              <ExplorerSection
                title="SOL Balance Changes"
                right={<span className="font-mono text-[12px] tabular-nums">{count(data.solChanges.length)}</span>}
              >
                <BalanceDeltaTable rows={data.solChanges} kind="sol" signer={data.signer} />
              </ExplorerSection>
            )}

            {hasTokenChanges && (
              <ExplorerSection
                title="Token Balance Changes"
                right={<span className="font-mono text-[12px] tabular-nums">{count(data.tokenChanges.length)}</span>}
              >
                <BalanceDeltaTable rows={data.tokenChanges} kind="token" signer={data.signer} />
              </ExplorerSection>
            )}
          </div>
        ) : (
          <ExplorerSection title="Balance Changes">
            <ExplorerEmpty
              title="Detailed balance deltas unavailable"
              detail={
                data.source === "blood"
                  ? "Served directly from Blood SVM's zero-RPC live transaction ring; RPC balance traces did not return within the timeout."
                  : "No non-zero SOL or SPL token balance changes were reported for this transaction."
              }
            />
          </ExplorerSection>
        )}

        {/* Instructions */}
        <ExplorerSection
          title="Instructions"
          right={
            <span className="font-mono text-[12px] tabular-nums">
              {count(data.instructions.length > 0 ? data.instructions.length : (data.ixCount ?? 0))}
            </span>
          }
        >
          {data.instructions.length > 0 ? (
            <ol className="divide-y divide-white/[0.06]">
              {data.instructions.map((ix, idx) => (
                <InstructionRow key={`${ix.program}-${idx}`} index={idx + 1} ix={ix} />
              ))}
            </ol>
          ) : (
            <ExplorerEmpty
              title="Instruction trace unavailable"
              detail={
                data.ixCount != null
                  ? `Blood SVM recorded ${count(data.ixCount)} top-level ${
                      data.ixCount === 1 ? "instruction" : "instructions"
                    }; parsed instruction accounts require RPC enrichment.`
                  : "No parsed instructions were returned for this transaction."
              }
            />
          )}
        </ExplorerSection>

        {/* Collapsible Program Logs */}
        <ExplorerSection
          title="Program Logs"
          right={
            data.logs.length > 0 ? (
              <div className="flex items-center gap-2">
                <CopyHashButton value={data.logs.join("\n")} label="Copy logs" size={12} />
                <button
                  type="button"
                  onClick={() => setLogsOpen((open) => !open)}
                  aria-expanded={logsOpen}
                  className="inline-flex h-7 items-center gap-1.5 rounded-[7px] border border-white/12 bg-white/[0.02] px-2.5 text-[12px] font-medium text-white/75 transition-colors hover:border-white/25 hover:bg-white/[0.06] hover:text-white"
                >
                  <span>
                    {logsOpen ? "Hide" : "Show"} ({count(data.logs.length)})
                  </span>
                  <CaretDown
                    size={12}
                    weight="bold"
                    className={`transition-transform duration-200 ${logsOpen ? "rotate-180" : ""}`}
                    aria-hidden
                  />
                </button>
              </div>
            ) : (
              <span className="font-mono text-[12px] text-white/40">0 lines</span>
            )
          }
        >
          {data.logs.length === 0 ? (
            <ExplorerEmpty
              title="No program logs captured"
              detail="Execution log lines appear when RPC returns full transaction metadata."
            />
          ) : logsOpen ? (
            <div className="max-h-[460px] overflow-auto bg-[#09090b] p-3.5 font-mono text-[12px] leading-relaxed [scrollbar-width:thin]">
              <ol className="space-y-0.5">
                {data.logs.map((line, idx) => (
                  <li key={idx} className="grid grid-cols-[2.25rem_minmax(0,1fr)] gap-2">
                    <span className="select-none text-right tabular-nums text-white/25">{idx + 1}</span>
                    <span className={`break-all whitespace-pre-wrap ${logLineTone(line)}`}>{line}</span>
                  </li>
                ))}
              </ol>
            </div>
          ) : (
            <div className="flex items-center justify-between gap-3 bg-[#09090b] px-4 py-3 text-[12.5px] text-white/50">
              <span className="truncate font-mono text-[12px] text-white/55">
                {data.logs[0]}
              </span>
              <button
                type="button"
                onClick={() => setLogsOpen(true)}
                className="shrink-0 font-medium text-accent transition-colors hover:text-white"
              >
                Expand {count(data.logs.length)} lines
              </button>
            </div>
          )}
        </ExplorerSection>
      </div>
    </ExplorerShell>
  );
}

function BalanceDeltaTable({
  rows,
  kind,
  signer,
}: {
  rows: ExplorerBalanceDelta[];
  kind: "sol" | "token";
  signer: string | null;
}): React.JSX.Element {
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[440px] border-collapse text-left text-[12.5px] tabular-nums">
        <thead>
          <tr className="border-b border-white/10 bg-white/[0.015] text-[11px] font-medium text-white/50">
            <th className="px-4 py-2 font-medium">{kind === "sol" ? "Account" : "Owner / Token"}</th>
            <th className="px-2.5 py-2 text-right font-medium">Before</th>
            <th className="px-2.5 py-2 text-right font-medium">After</th>
            <th className="px-4 py-2 text-right font-medium">Change</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-white/[0.06]">
          {rows.map((row, idx) => {
            const positive = row.delta > 0;
            const tone = positive ? "text-up" : "text-down";
            const displayAddr = kind === "token" && row.owner ? row.owner : row.account;
            const knownProg = programLabel(displayAddr);
            const isSigner = signer !== null && displayAddr === signer;

            return (
              <tr key={`${row.account}-${row.mint ?? idx}-${idx}`} className="transition-colors hover:bg-white/[0.03]">
                <td className="max-w-[210px] px-4 py-2.5">
                  <div className="flex min-w-0 items-baseline gap-1.5">
                    <Link
                      href={`/explorer/address/${displayAddr}`}
                      title={displayAddr}
                      className="truncate font-mono text-[12px] text-bone transition-colors hover:text-accent hover:underline"
                    >
                      {knownProg ?? short(displayAddr, 5)}
                    </Link>
                    {isSigner && (
                      <span className="shrink-0 font-mono text-[10.5px] font-semibold text-accent">
                        Signer
                      </span>
                    )}
                  </div>
                  {kind === "token" && row.mint && (
                    <div className="mt-0.5 flex items-center gap-1.5 text-[11px] text-white/45">
                      <Link
                        href={`/explorer/address/${row.mint}`}
                        title={row.mint}
                        className="truncate font-mono transition-colors hover:text-white/80 hover:underline"
                      >
                        {row.symbol ?? short(row.mint, 4)}
                      </Link>
                    </div>
                  )}
                </td>
                <td className="whitespace-nowrap px-2.5 py-2.5 text-right font-mono text-[12px] text-white/65">
                  {kind === "sol" ? `${formatSolAmount(row.before)} SOL` : amount(row.before)}
                </td>
                <td className="whitespace-nowrap px-2.5 py-2.5 text-right font-mono text-[12px] text-white/80">
                  {kind === "sol" ? `${formatSolAmount(row.after)} SOL` : amount(row.after)}
                </td>
                <td className={`whitespace-nowrap px-4 py-2.5 text-right font-mono text-[12px] font-semibold ${tone}`}>
                  {kind === "sol" ? `${formatSolAmount(row.delta, true)} SOL` : formatSignedTokens(row.delta)}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function InstructionRow({
  index,
  ix,
}: {
  index: number;
  ix: ExplorerInstructionSummary;
}): React.JSX.Element {
  const [expanded, setExpanded] = useState(false);
  const label = ix.programName ?? programLabel(ix.program);
  const visibleAccounts = expanded ? ix.accounts : ix.accounts.slice(0, 6);
  const hiddenCount = ix.accounts.length - visibleAccounts.length;

  return (
    <li className="px-4 py-3">
      <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-1">
        <span className="font-mono text-[12px] font-semibold tabular-nums text-white/40">#{index}</span>
        <Link
          href={`/explorer/address/${ix.program}`}
          title={ix.program}
          className="text-[13.5px] font-semibold text-bone transition-colors hover:text-accent hover:underline"
        >
          {label ?? short(ix.program, 6)}
        </Link>
        {label && (
          <Link
            href={`/explorer/address/${ix.program}`}
            title={ix.program}
            className="font-mono text-[11.5px] text-white/40 transition-colors hover:text-white/75"
          >
            {short(ix.program, 4)}
          </Link>
        )}
        {ix.type && (
          <>
            <span aria-hidden className="text-white/25">
              ·
            </span>
            <span className="font-mono text-[12px] font-medium text-accent">{ix.type}</span>
          </>
        )}
      </div>

      {ix.accounts.length > 0 && (
        <div className="mt-2 flex flex-wrap items-center gap-x-2.5 gap-y-1 pl-6 text-[11.5px]">
          {ix.type && /^(transfer|transferChecked|createAccount|createAccountWithSeed|transferWithSeed)$/i.test(ix.type) && ix.accounts.length >= 2 ? (
            <>
              <Link
                href={`/explorer/address/${ix.accounts[0]}`}
                title={ix.accounts[0]}
                className="font-mono text-white/80 transition-colors hover:text-white hover:underline"
              >
                {programLabel(ix.accounts[0]) ?? short(ix.accounts[0], 5)}
              </Link>
              <span aria-hidden className="font-mono text-white/40">
                →
              </span>
              <Link
                href={`/explorer/address/${ix.accounts[1]}`}
                title={ix.accounts[1]}
                className="font-mono text-bone transition-colors hover:text-accent hover:underline"
              >
                {programLabel(ix.accounts[1]) ?? short(ix.accounts[1], 5)}
              </Link>
              {ix.accounts.slice(2, expanded ? undefined : 5).map((acc, accIdx) => {
                const accLabel = programLabel(acc);
                return (
                  <Link
                    key={`${acc}-${accIdx}`}
                    href={`/explorer/address/${acc}`}
                    title={accLabel ? `${accLabel} (${acc})` : acc}
                    className="font-mono text-white/55 transition-colors hover:text-white hover:underline"
                  >
                    {accLabel ?? short(acc, 4)}
                  </Link>
                );
              })}
            </>
          ) : (
            visibleAccounts.map((acc, accIdx) => {
              const accLabel = programLabel(acc);
              return (
                <Link
                  key={`${acc}-${accIdx}`}
                  href={`/explorer/address/${acc}`}
                  title={accLabel ? `${accLabel} (${acc})` : acc}
                  className="font-mono text-white/70 transition-colors hover:text-white hover:underline"
                >
                  {accLabel ?? short(acc, 4)}
                </Link>
              );
            })
          )}
          {hiddenCount > 0 && (
            <button
              type="button"
              onClick={() => setExpanded(true)}
              className="font-medium text-accent transition-colors hover:text-white"
            >
              +{count(hiddenCount)} more
            </button>
          )}
          {expanded && ix.accounts.length > 6 && (
            <button
              type="button"
              onClick={() => setExpanded(false)}
              className="font-medium text-white/45 transition-colors hover:text-white"
            >
              Collapse
            </button>
          )}
        </div>
      )}
    </li>
  );
}
