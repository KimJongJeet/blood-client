"use client";

import { ArrowClockwise, CaretLeft, CaretRight } from "@phosphor-icons/react";
import Link from "next/link";
import { useCallback, useEffect, useMemo, useState } from "react";
import { SolMark } from "@/components/icons/BrandIcons";
import { SpoofMaskMark, TerminalOriginMark } from "@/components/icons/TerminalIcons";
import type { ExplorerBlockDetailData, ExplorerTxSummary } from "@/lib/explorer-read";
import { count, short } from "@/lib/format";
import { age, amount, dollars } from "@/lib/money";
import {
  CopyHashButton,
  ExplorerEmpty,
  ExplorerLoading,
  type ExplorerMetricItem,
  ExplorerMetricStrip,
  ExplorerSection,
  ExplorerShell,
  ExplorerTxKindLabel,
  ExternalSolanaLink,
} from "./ExplorerParts";

type TxFilter = "all" | "swaps" | "spoofs" | "fundings" | "launches";

const FILTERS: { id: TxFilter; label: string }[] = [
  { id: "all", label: "All" },
  { id: "swaps", label: "Swaps" },
  { id: "spoofs", label: "Spoofs" },
  { id: "fundings", label: "Fundings" },
  { id: "launches", label: "Launches" },
];

function formatUtcTimestamp(atMs: number | null): string {
  if (atMs === null || atMs <= 0) return "—";
  const d = new Date(atMs);
  return `${d.toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
    timeZone: "UTC",
  })} UTC`;
}

function formatLamportsSol(lamports: number | null): string {
  if (lamports === null || !Number.isFinite(lamports)) return "—";
  const sol = lamports / 1_000_000_000;
  if (sol === 0) return "0 SOL";
  if (sol < 0.00001) return `${sol.toFixed(6)} SOL`;
  return `${Number(sol.toFixed(5))} SOL`;
}

function formatTxAmount(tx: ExplorerTxSummary): string {
  if (tx.usd !== null && tx.usd > 0) return dollars(tx.usd);
  if (tx.sol !== null && tx.sol > 0) {
    if (tx.sol >= 1000) return `${amount(tx.sol)} SOL`;
    if (tx.sol >= 1) return `${tx.sol.toFixed(2)} SOL`;
    return `${tx.sol.toFixed(4)} SOL`;
  }
  return "—";
}

function matchesFilter(tx: ExplorerTxSummary, filter: TxFilter): boolean {
  switch (filter) {
    case "all":
      return true;
    case "swaps":
      return tx.kind === "buy" || tx.kind === "sell";
    case "spoofs":
      return tx.masked > 0;
    case "fundings":
      return tx.kind === "funding";
    case "launches":
      return tx.kind === "create";
  }
}

/**
 * Full block inspector for `/explorer/block/[slot]`.
 * Shows Blood verification & sBPF execution metrics, validator metadata, and filterable block transactions.
 */
export function ExplorerBlockView({ slot }: { slot: number }) {
  const [data, setData] = useState<ExplorerBlockDetailData | null>(null);
  const [fetchedAt, setFetchedAt] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<{ status: number; message: string } | null>(null);
  const [filter, setFilter] = useState<TxFilter>("all");
  const [attempt, setAttempt] = useState(0);

  const reload = useCallback(() => {
    setAttempt((n) => n + 1);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(null);

    (async () => {
      try {
        const res = await fetch(`/api/explorer/block/${slot}`, {
          cache: "no-store",
          signal: controller.signal,
        });
        if (!res.ok) {
          let message = res.status === 404 ? "Block was skipped or is not available." : "Unable to load block.";
          try {
            const body = (await res.json()) as { error?: string };
            if (body?.error) message = body.error;
          } catch {
            // Keep default status message.
          }
          if (!controller.signal.aborted) {
            setData(null);
            setError({ status: res.status, message });
            setLoading(false);
          }
          return;
        }
        const json = (await res.json()) as ExplorerBlockDetailData;
        if (!controller.signal.aborted) {
          setData(json);
          setFetchedAt(Date.now());
          setError(null);
          setLoading(false);
        }
      } catch {
        if (!controller.signal.aborted) {
          setData(null);
          setError({ status: 0, message: "Network error while reading block." });
          setLoading(false);
        }
      }
    })();

    return () => controller.abort();
  }, [slot, attempt]);

  const block = data?.block ?? null;
  const txs = data?.txs ?? [];

  const filterCounts = useMemo(() => {
    let swaps = 0;
    let spoofs = 0;
    let fundings = 0;
    let launches = 0;
    for (const tx of txs) {
      if (tx.kind === "buy" || tx.kind === "sell") swaps++;
      if (tx.masked > 0) spoofs++;
      if (tx.kind === "funding") fundings++;
      if (tx.kind === "create") launches++;
    }
    return {
      all: txs.length,
      swaps,
      spoofs,
      fundings,
      launches,
    };
  }, [txs]);

  const filteredTxs = useMemo(() => txs.filter((tx) => matchesFilter(tx, filter)), [txs, filter]);

  const metrics: ExplorerMetricItem[] = useMemo(() => {
    if (!block) return [];
    const swapCount = Math.max(block.swaps, filterCounts.swaps);
    const fundingCount = Math.max(block.fundings, filterCounts.fundings);
    const spoofCount = Math.max(block.maskedCount, filterCounts.spoofs);
    const launchCount = Math.max(block.births, filterCounts.launches);

    const verifiedParts = [
      block.shreds !== null ? `${count(block.shreds)} shreds` : null,
      block.signatures !== null ? `${count(block.signatures)} sigs` : null,
    ].filter(Boolean);

    return [
      {
        label: "Transactions",
        value: block.txCount !== null ? count(block.txCount) : count(txs.length),
        sub: txs.length > 0 ? `${count(txs.length)} indexed in view` : "Block total",
      },
      {
        label: "Blood Verified",
        value:
          block.source === "blood"
            ? block.lateMs !== null
              ? `${count(block.lateMs)} ms`
              : "Verified"
            : "Blood State",
        sub:
          verifiedParts.length > 0
            ? verifiedParts.join(" · ")
            : block.source === "blood"
              ? "Verified from shreds"
              : "Indexed block",
        tone: block.source === "blood" ? "text-up" : "text-white/75",
      },
      {
        label: "SVM Execution",
        value: block.execUs !== null ? `${count(block.execUs)} µs` : "—",
        sub:
          block.passed !== null && block.ran !== null
            ? block.ran > 0
              ? `${count(block.passed)} / ${count(block.ran)} passed`
              : "No swap txns"
            : "Outside live sBPF ring",
        title:
          block.execUs !== null
            ? `${(block.execUs / 1000).toFixed(2)} ms total sBPF replay time`
            : undefined,
      },
      {
        label: "Coin Swaps",
        value: count(swapCount),
        sub: launchCount > 0 ? `${count(launchCount)} launches` : "DEX & curve fills",
      },
      {
        label: "SOL Fundings",
        value: count(fundingCount),
        sub: fundingCount > 0 ? "Direct SOL inflows" : "None indexed",
        tone: fundingCount > 0 ? "text-[#60a5fa]" : "text-bone",
      },
      {
        label: "Spoofs Caught",
        value:
          spoofCount > 0 ? (
            <span className="inline-flex items-center gap-1.5">
              <SpoofMaskMark size={18} animate />
              <span>{count(spoofCount)}</span>
            </span>
          ) : (
            count(spoofCount)
          ),
        sub: spoofCount > 0 ? "Anti-masking hit" : "No decoys detected",
        tone: spoofCount > 0 ? "text-[#fbbf24]" : "text-bone",
      },
    ];
  }, [block, txs.length, filterCounts]);

  const skippedGap = block && block.parent !== null && slot - block.parent > 1 ? slot - block.parent - 1 : 0;
  const ageText =
    block?.at && fetchedAt > 0
      ? `${age(Math.max(0, Math.floor((fetchedAt - block.at) / 1000)))} ago`
      : null;

  return (
    <ExplorerShell crumbs={[{ label: `Block #${count(slot)}` }]}>
      <div className="space-y-5">
        {/* Header bar with Block #<slot>, prev/next navigation, copy blockhash, Solana.com cross-check */}
        <header className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
          <div className="min-w-0">
            <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
              <h1 className="font-display text-[26px] font-bold leading-none tracking-[-0.03em] tabular-nums text-bone sm:text-[32px]">
                Block #{count(slot)}
              </h1>
              {block && (
                <span className="font-mono text-[12px] text-white/45">
                  {block.source === "blood" ? "Blood node · local P2P" : "Blood State NVMe"}
                </span>
              )}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="inline-flex items-center overflow-hidden rounded-[8px] border border-white/12 bg-panel">
              {slot > 1 ? (
                <Link
                  href={`/explorer/block/${slot - 1}`}
                  aria-label={`Previous block ${slot - 1}`}
                  className="inline-flex h-8 items-center gap-1 border-r border-white/10 px-2.5 text-[12.5px] font-medium text-white/75 transition-colors hover:bg-white/[0.06] hover:text-white"
                >
                  <CaretLeft size={13} weight="bold" aria-hidden />
                  <span>Prev</span>
                </Link>
              ) : (
                <span className="inline-flex h-8 items-center gap-1 border-r border-white/10 px-2.5 text-[12.5px] text-white/25">
                  <CaretLeft size={13} weight="bold" aria-hidden />
                  <span>Prev</span>
                </span>
              )}
              <Link
                href={`/explorer/block/${slot + 1}`}
                aria-label={`Next block ${slot + 1}`}
                className="inline-flex h-8 items-center gap-1 px-2.5 text-[12.5px] font-medium text-white/75 transition-colors hover:bg-white/[0.06] hover:text-white"
              >
                <span>Next</span>
                <CaretRight size={13} weight="bold" aria-hidden />
              </Link>
            </div>

            <ExternalSolanaLink kind="block" value={slot} className="ml-1" />
          </div>
        </header>

        {loading && !data ? (
          <ExplorerLoading label={`Reading block #${count(slot)} from Blood node…`} />
        ) : error ? (
          <ExplorerSection title="Block Unavailable">
            <ExplorerEmpty
              title={error.status === 404 ? `Slot #${count(slot)} has no block` : "Could not load block"}
              detail={error.message}
              action={
                <div className="flex flex-wrap items-center justify-center gap-2">
                  <button
                    type="button"
                    onClick={reload}
                    className="inline-flex h-8 items-center gap-1.5 rounded-[8px] border border-white/15 bg-white/[0.04] px-3 text-[12.5px] font-semibold text-bone transition-colors hover:border-white/30 hover:bg-white/[0.08]"
                  >
                    <ArrowClockwise size={13} weight="bold" aria-hidden />
                    <span>Retry</span>
                  </button>
                  <Link
                    href={`/explorer/block/${slot + 1}`}
                    className="inline-flex h-8 items-center gap-1 rounded-[8px] border border-white/15 px-3 text-[12.5px] font-medium text-white/75 transition-colors hover:border-white/30 hover:text-white"
                  >
                    <span>Next slot</span>
                    <CaretRight size={13} weight="bold" aria-hidden />
                  </Link>
                </div>
              }
            />
          </ExplorerSection>
        ) : block ? (
          <>
            {/* 6-cell KPI Strip */}
            <ExplorerMetricStrip items={metrics} />

            {/* Block metadata hairline row */}
            <dl className="grid gap-px overflow-hidden rounded-[12px] border border-white/10 bg-white/10 sm:grid-cols-2 lg:grid-cols-4">
              <div className="min-w-0 bg-panel px-4 py-3">
                <dt className="text-[12px] font-medium text-white/45">Leader Validator</dt>
                <dd className="mt-1 flex min-w-0 items-center gap-1.5 text-[13px]">
                  {block.leader ? (
                    <>
                      <Link
                        href={`/explorer/address/${block.leader}`}
                        title={block.leader}
                        className="truncate font-mono font-medium text-bone transition-colors hover:text-accent"
                      >
                        {short(block.leader, 6)}
                      </Link>
                      {block.leaderName && (
                        <span className="shrink-0 text-[12px] text-white/45">{block.leaderName}</span>
                      )}
                      <CopyHashButton value={block.leader} size={12} className="-my-1" />
                    </>
                  ) : (
                    <span className="text-white/40">—</span>
                  )}
                </dd>
              </div>

              <div className="min-w-0 bg-panel px-4 py-3">
                <dt className="text-[12px] font-medium text-white/45">Parent Slot</dt>
                <dd className="mt-1 flex min-w-0 items-baseline gap-2 text-[13px] tabular-nums">
                  {block.parent !== null ? (
                    <>
                      <Link
                        href={`/explorer/block/${block.parent}`}
                        className="font-mono font-medium text-bone transition-colors hover:text-accent"
                      >
                        #{count(block.parent)}
                      </Link>
                      {skippedGap > 0 && (
                        <span className="truncate font-mono text-[12px] text-white/45">
                          {count(skippedGap)} skipped
                        </span>
                      )}
                    </>
                  ) : (
                    <span className="text-white/40">—</span>
                  )}
                </dd>
              </div>

              <div className="min-w-0 bg-panel px-4 py-3">
                <dt className="text-[12px] font-medium text-white/45">Blockhash</dt>
                <dd className="mt-1 flex min-w-0 items-center gap-1.5 text-[13px]">
                  {block.hash ? (
                    <>
                      <span title={block.hash} className="truncate font-mono text-white/85">
                        {short(block.hash, 8)}
                      </span>
                      <CopyHashButton value={block.hash} size={12} className="-my-1" />
                    </>
                  ) : (
                    <span className="text-white/40">—</span>
                  )}
                </dd>
              </div>

              <div className="min-w-0 bg-panel px-4 py-3">
                <dt className="text-[12px] font-medium text-white/45">Timestamp</dt>
                <dd className="mt-1 truncate text-[13px] tabular-nums text-white/85">
                  {block.at ? (
                    <span title={formatUtcTimestamp(block.at)}>
                      {formatUtcTimestamp(block.at)}
                      {ageText && <span className="ml-1.5 text-[12px] text-white/45">({ageText})</span>}
                    </span>
                  ) : (
                    <span className="text-white/40">—</span>
                  )}
                </dd>
              </div>
            </dl>

            {/* Filterable Block Transactions Table */}
            <ExplorerSection
              title={
                <span className="inline-flex items-baseline gap-2">
                  <span>Block Transactions</span>
                  <span className="font-mono text-[12px] font-normal tabular-nums text-white/45">
                    {count(filteredTxs.length)}
                  </span>
                </span>
              }
              right={
                <div
                  role="tablist"
                  aria-label="Filter block transactions"
                  className="inline-flex flex-wrap items-center gap-0.5 rounded-[8px] border border-white/10 bg-ink p-0.5"
                >
                  {FILTERS.map((item) => {
                    const active = filter === item.id;
                    const n = filterCounts[item.id];
                    const showSpoofIcon = item.id === "spoofs" && filterCounts.spoofs > 0;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        role="tab"
                        aria-selected={active}
                        onClick={() => setFilter(item.id)}
                        className={`inline-flex items-center gap-1 rounded-[6px] px-2.5 py-1 text-[12px] font-semibold transition-colors ${
                          active ? "bg-well text-bone" : "text-white/50 hover:text-white/85"
                        }`}
                      >
                        {showSpoofIcon && <SpoofMaskMark size={13} />}
                        <span>{item.label}</span>
                        <span
                          className={`ml-0.5 font-mono text-[12px] tabular-nums ${
                            showSpoofIcon
                              ? "font-semibold text-[#fbbf24]"
                              : active
                                ? "text-white/70"
                                : "text-white/35"
                          }`}
                        >
                          {n}
                        </span>
                      </button>
                    );
                  })}
                </div>
              }
            >
              {filteredTxs.length > 0 ? (
                <div>
                  {/* Desktop header */}
                  <div className="hidden border-b border-white/10 bg-white/[0.02] px-4 py-2 text-[12px] font-medium text-white/60 md:grid md:grid-cols-[minmax(0,1.2fr)_70px_minmax(0,1.2fr)_minmax(80px,0.7fr)_96px_96px_68px] md:items-center md:gap-3">
                    <span>Signature</span>
                    <span>Kind</span>
                    <span>Signer / Terminal</span>
                    <span>Asset</span>
                    <span className="text-right">Amount</span>
                    <span className="text-right">Fee</span>
                    <span className="text-right">CU</span>
                  </div>

                  <ul className="divide-y divide-white/[0.07]">
                    {filteredTxs.map((tx) => (
                      <BlockTxRow key={tx.sig} tx={tx} />
                    ))}
                  </ul>
                </div>
              ) : (
                <ExplorerEmpty
                  title={txs.length === 0 ? "No indexed transactions in this block" : `No ${filter} in this block`}
                  detail={
                    txs.length === 0
                      ? "Blood indexes live swaps, launches, and SOL fundings inside the active sBPF ring. Use Solana.com above for non-DeFi vote or system transactions."
                      : "Switch back to All to inspect every recorded transaction in this slot."
                  }
                  action={
                    filter !== "all" ? (
                      <button
                        type="button"
                        onClick={() => setFilter("all")}
                        className="h-8 rounded-[8px] border border-white/15 px-3 text-[12.5px] font-medium text-white/80 transition-colors hover:border-white/30 hover:text-white"
                      >
                        Show all transactions
                      </button>
                    ) : undefined
                  }
                />
              )}
            </ExplorerSection>
          </>
        ) : null}
      </div>
    </ExplorerShell>
  );
}

/** One responsive transaction row in Block Transactions. */
function BlockTxRow({ tx }: { tx: ExplorerTxSummary }) {
  const isSpoof = tx.masked > 0;
  const amountText = formatTxAmount(tx);
  const feeText = formatLamportsSol(tx.fee);
  const txStatus = tx.status ?? (tx.ok === true ? "ok" : tx.ok === false ? "failed" : "unknown");

  return (
    <li
      className={`px-4 py-2.5 transition-colors hover:bg-blood/[0.09] md:grid md:grid-cols-[minmax(0,1.2fr)_70px_minmax(0,1.2fr)_minmax(80px,0.7fr)_96px_96px_68px] md:items-center md:gap-3 ${
        isSpoof ? "border-l-[3px] border-l-[#fbbf24] bg-[#fbbf24]/[0.075] pl-[13px]" : ""
      }`}
    >
      {/* Mobile view (< md) */}
      <div className="space-y-1.5 md:hidden">
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <ExplorerTxKindLabel kind={tx.kind} />
            <Link
              href={`/explorer/tx/${tx.sig}`}
              className="truncate font-mono text-[12.5px] font-medium text-bone hover:text-accent"
            >
              {short(tx.sig, 6)}
            </Link>
            {txStatus === "failed" && (
              <span className="shrink-0 font-mono text-[12px] font-semibold text-down">Failed</span>
            )}
            {txStatus === "unknown" && (
              <span className="shrink-0 font-mono text-[12px] text-white/45">Unverified</span>
            )}
          </div>
          <span className="shrink-0 font-mono text-[12.5px] font-semibold tabular-nums text-bone">
            {amountText}
          </span>
        </div>

        <div className="flex items-center justify-between gap-2 text-[12px] text-white/55">
          <div className="flex min-w-0 items-center gap-1.5">
            <TerminalOriginMark
              origin={tx.origin}
              masked={tx.masked}
              maskKind={tx.maskKind}
              size={15}
              showSpoofGlyph={isSpoof}
              showDecoyLogo={isSpoof}
            />
            {tx.signer ? (
              <Link href={`/explorer/address/${tx.signer}`} className="truncate font-mono hover:text-white">
                {short(tx.signer, 4)}
              </Link>
            ) : (
              <span className="font-mono text-white/35">—</span>
            )}
            {tx.mint && (
              <>
                <span className="text-white/25">·</span>
                <Link
                  href={`/explorer/address/${tx.mint}`}
                  className="truncate font-medium text-white/80 hover:text-accent"
                >
                  {tx.symbol ?? short(tx.mint, 4)}
                </Link>
              </>
            )}
          </div>
          <span className="shrink-0 font-mono tabular-nums text-white/55">
            {tx.units !== null && tx.units > 0 ? `${count(tx.units)} CU` : feeText}
          </span>
        </div>
      </div>

      {/* Desktop Col 1: Signature */}
      <div className="hidden min-w-0 items-center gap-2 md:flex">
        <Link
          href={`/explorer/tx/${tx.sig}`}
          title={tx.sig}
          className="truncate font-mono text-[12.5px] font-medium text-bone transition-colors hover:text-accent"
        >
          {short(tx.sig, 8)}
        </Link>
        {txStatus === "failed" && (
          <span className="shrink-0 font-mono text-[12px] font-semibold text-down">Failed</span>
        )}
        {txStatus === "unknown" && (
          <span className="shrink-0 font-mono text-[12px] text-white/45">Unverified</span>
        )}
      </div>

      {/* Desktop Col 2: Kind */}
      <div className="hidden md:block">
        <ExplorerTxKindLabel kind={tx.kind} />
      </div>

      {/* Desktop Col 3: Signer + Terminal / Anti-masking mark */}
      <div className="hidden min-w-0 items-center gap-1.5 md:flex">
        <TerminalOriginMark
          origin={tx.origin}
          masked={tx.masked}
          maskKind={tx.maskKind}
          size={15}
          showSpoofGlyph={isSpoof}
          showDecoyLogo={isSpoof}
        />
        {tx.signer ? (
          <Link
            href={`/explorer/address/${tx.signer}`}
            title={tx.signer}
            className="truncate font-mono text-[12.5px] text-white/75 transition-colors hover:text-white"
          >
            {short(tx.signer, 5)}
          </Link>
        ) : (
          <span className="font-mono text-[12.5px] text-white/35">—</span>
        )}
      </div>

      {/* Desktop Col 4: Asset */}
      <div className="hidden min-w-0 md:block">
        {tx.mint ? (
          <Link
            href={`/explorer/address/${tx.mint}`}
            title={tx.mint}
            className="block truncate text-[13px] font-semibold text-bone transition-colors hover:text-accent"
          >
            {tx.symbol ?? short(tx.mint, 4)}
          </Link>
        ) : tx.kind === "funding" ? (
          <span className="inline-flex items-center gap-1 text-[12.5px] font-medium text-white/80">
            <SolMark size={11} />
            SOL
          </span>
        ) : (
          <span className="text-[12px] text-white/40">—</span>
        )}
      </div>

      {/* Desktop Col 5: Amount */}
      <span className="hidden whitespace-nowrap text-right font-mono text-[12.5px] font-medium tabular-nums text-white/90 md:block">
        {amountText}
      </span>

      {/* Desktop Col 6: Fee */}
      <span className="hidden whitespace-nowrap text-right font-mono text-[12px] tabular-nums text-white/65 md:block">
        {feeText}
      </span>

      {/* Desktop Col 7: CU */}
      <span className="hidden whitespace-nowrap text-right font-mono text-[12px] tabular-nums text-white/65 md:block">
        {tx.units !== null && tx.units > 0 ? count(tx.units) : "—"}
      </span>
    </li>
  );
}
