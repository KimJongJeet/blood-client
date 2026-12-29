"use client";

import { ArrowRight, ArrowUpRight, GitBranch } from "@phosphor-icons/react";
import Link from "next/link";
import type React from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { SolMark } from "@/components/icons/BrandIcons";
import { SpoofedTerminalMark, SpoofMaskMark, TerminalGlyph, TerminalOriginMark } from "@/components/icons/TerminalIcons";
import { Price } from "@/components/market/parts";
import {
  type ExplorerAddressData,
  type ExplorerAddressPosition,
  type ExplorerAddressTrade,
  type ExplorerFundingEdge,
  programLabel,
} from "@/lib/explorer-read";
import { count, short, size } from "@/lib/format";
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
  ExternalSolanaLink,
} from "./ExplorerParts";

type AddressTab = "trades" | "positions" | "funded" | "account";

const KIND_TITLES: Record<ExplorerAddressData["kind"], string> = {
  wallet: "Wallet",
  mint: "Token Mint",
  pool: "Liquidity Pool",
  program: "Program",
};

const HOP_LABELS = ["Direct Funder", "Grandparent", "Ancestor"];

function formatSol(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return "-";
  if (value === 0) return "0";
  const abs = Math.abs(value);
  const sign = value < 0 ? "-" : "";
  if (abs < 0.0001) return `${sign}<0.0001`;
  if (abs < 0.01) return `${sign}${Number(abs.toFixed(4))}`;
  if (abs < 1) return `${sign}${Number(abs.toFixed(3))}`;
  if (abs < 100) return `${sign}${Number(abs.toFixed(2))}`;
  if (abs < 10_000) return `${sign}${Number(abs.toFixed(1)).toLocaleString("en-US")}`;
  return `${sign}${amount(abs)}`;
}

function formatSignedDollars(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return "-";
  if (Math.abs(value) < 0.005) return "$0";
  const formatted = dollars(Math.abs(value));
  return value > 0 ? `+${formatted}` : `-${formatted}`;
}

function formatUtcTimestamp(ms: number | null | undefined): string {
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

function entityTone(kind: ExplorerAddressData["labelKind"]): string {
  switch (kind) {
    case "mixer":
      return "text-down";
    case "bridge":
      return "text-[#fbbf24]";
    case "cex":
      return "text-[#60a5fa]";
    case "bot":
      return "text-[#c4b5fd]";
    default:
      return "text-bone";
  }
}

function entityKindLabel(kind: ExplorerAddressData["labelKind"]): string | null {
  switch (kind) {
    case "cex":
      return "CEX";
    case "bridge":
      return "Bridge";
    case "mixer":
      return "Mixer";
    case "bot":
      return "Bot";
    default:
      return null;
  }
}

function sourceLabel(source: ExplorerAddressData["source"]): string {
  if (source === "blood") return "Zero-RPC Blood SVM";
  if (source === "blood+rpc") return "Blood SVM + RPC";
  return "RPC Fallback";
}

function pickInitialTab(data: ExplorerAddressData): AddressTab {
  if (data.trades.length > 0) return "trades";
  if (data.positions.length > 0) return "positions";
  if (data.fundedChildren.length > 0) return "funded";
  if (data.kind === "program" || data.account || data.rpcTokens.length > 0) return "account";
  return "trades";
}

export function ExplorerAddressView({ address }: { address: string }): React.JSX.Element {
  const [data, setData] = useState<ExplorerAddressData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [tab, setTab] = useState<AddressTab>("trades");
  const tabLockedRef = useRef(false);
  const [now, setNow] = useState<number | null>(null);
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

    fetch(`/api/explorer/address/${encodeURIComponent(address)}`, {
      signal: controller.signal,
      cache: "no-store",
    })
      .then(async (res) => {
        if (!res.ok) {
          let message = `Unable to inspect address (${res.status}).`;
          try {
            const body = (await res.json()) as { error?: string };
            if (body?.error) message = body.error;
          } catch {
            // Keep default HTTP message
          }
          throw new Error(message);
        }
        return (await res.json()) as ExplorerAddressData;
      })
      .then((payload) => {
        setData(payload);
        setLoading(false);
        if (!tabLockedRef.current) {
          setTab(pickInitialTab(payload));
        }
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        setError(err instanceof Error ? err.message : "Failed to load address data.");
        setLoading(false);
      });

    return () => controller.abort();
  }, [address, reloadNonce]);

  const handleSelectTab = useCallback((next: AddressTab) => {
    tabLockedRef.current = true;
    setTab(next);
  }, []);

  const handleRetry = useCallback(() => {
    setReloadNonce((n) => n + 1);
  }, []);

  const mintMetrics = useMemo<ExplorerMetricItem[]>(() => {
    if (!data?.mintInfo) return [];
    const m = data.mintInfo;
    const safety = m.safety;

    let authorityValue: React.ReactNode = "Pending";
    let authorityTone = "text-white/45";
    let authoritySub: React.ReactNode = undefined;

    if (safety) {
      const extras: string[] = [];
      if (safety.mutable === true) extras.push("Mutable meta");
      else if (safety.mutable === false) extras.push("Immutable");
      if (safety.transferFeePct && safety.transferFeePct > 0) {
        extras.push(`${safety.transferFeePct}% fee`);
      }
      if (safety.permanentDelegate) extras.push("Delegate");
      if (safety.transferHook) extras.push("Hook");

      if (!safety.mintable && !safety.freezable) {
        authorityValue = "Revoked";
        authorityTone = "text-up";
        authoritySub = extras.length > 0 ? extras.join(" · ") : "Mint & freeze revoked";
      } else if (safety.mintable && safety.freezable) {
        authorityValue = "Mint & freeze";
        authorityTone = "text-down";
        authoritySub = extras.length > 0 ? extras.join(" · ") : "Both authorities active";
      } else if (safety.mintable) {
        authorityValue = "Mint active";
        authorityTone = "text-down";
        authoritySub = extras.length > 0 ? extras.join(" · ") : "Freeze revoked";
      } else {
        authorityValue = "Freeze active";
        authorityTone = "text-down";
        authoritySub = extras.length > 0 ? extras.join(" · ") : "Mint revoked";
      }
    }

    let lpValue: React.ReactNode = "Unverified";
    let lpTone = "text-white/55";
    let lpSub: React.ReactNode = undefined;

    if (safety?.lockKind === "curve") {
      lpValue = "Bonding curve";
      lpTone = "text-[#fbbf24]";
      lpSub = m.bonded ? "Graduated" : "Active curve";
    } else if (safety?.lockKind === "burned") {
      const pct = safety.locked != null ? `${Math.round(safety.locked)}%` : "100%";
      lpValue = `LP burned ${pct}`;
      lpTone = "text-up";
      lpSub = m.bonded ? "Migrated pool" : "Locked liquidity";
    } else if (m.bonded) {
      lpValue = "Graduated";
      lpTone = "text-bone";
      lpSub = formatRelativeAge(m.bonded, now);
    }

    return [
      {
        label: "Market Cap",
        value: dollars(m.mcapUsd),
        sub: m.made ? `Born ${formatRelativeAge(m.made, now)}` : undefined,
      },
      {
        label: "Price",
        value: <Price of={m.priceUsd} />,
        sub: m.symbol,
      },
      {
        label: "Holders",
        value: m.holders != null ? count(m.holders) : "-",
        sub: m.whole ? "Full Blood index" : "Live stream",
      },
      {
        label: "Supply",
        value: m.supply != null ? amount(m.supply) : "-",
        sub: m.slot ? (
          <Link href={`/explorer/block/${m.slot}`} className="font-mono hover:text-white hover:underline">
            Slot {count(m.slot)}
          </Link>
        ) : undefined,
      },
      {
        label: "Authorities",
        value: authorityValue,
        tone: authorityTone,
        sub: authoritySub,
      },
      {
        label: "LP / Curve",
        value: lpValue,
        tone: lpTone,
        sub: lpSub,
      },
    ];
  }, [data?.mintInfo, now]);

  const telemetryMetrics = useMemo<ExplorerMetricItem[]>(() => {
    if (!data) return [];
    const { stats, solBalance, solPrice, maker } = data;
    const totalVolume = stats.boughtUsd + stats.soldUsd;
    const totalTrades = stats.buys + stats.sells;
    const hasActivity = totalTrades > 0 || stats.holdingsCount > 0 || stats.holdingsUsd > 0;
    const pnlFlat = Math.abs(stats.pnlUsd) < 0.005;
    const pnlTone = !hasActivity
      ? "text-white/45"
      : pnlFlat
        ? "text-white/75"
        : stats.pnlUsd > 0
          ? "text-up"
          : "text-down";

    const solUsdWorth =
      solBalance != null && solPrice != null && solPrice > 0 ? dollars(solBalance * solPrice) : null;

    const madeCount = maker?.made ?? 0;
    const forensicFlags = stats.earlyCount + stats.hiddenSplitCount;
    const launchHeadline =
      madeCount > 0
        ? `${count(madeCount)} launched`
        : forensicFlags > 0
          ? `${count(stats.earlyCount)} early`
          : "Clean";
    const launchTone =
      stats.hiddenSplitCount > 0
        ? "text-[#fbbf24]"
        : madeCount > 0 || stats.earlyCount > 0
          ? "text-bone"
          : "text-white/55";

    return [
      {
        label: "SOL Balance",
        value: (
          <span className="inline-flex items-center gap-1.5">
            <SolMark size={15} />
            <span>{formatSol(solBalance)}</span>
          </span>
        ),
        sub: solUsdWorth ?? (data.account ? `${count(data.account.lamports)} lamports` : "Unindexed balance"),
      },
      {
        label: "Total PnL",
        value: hasActivity ? formatSignedDollars(stats.pnlUsd) : "-",
        tone: pnlTone,
        sub: hasActivity ? "Realized + unrealized" : "No tracked swaps",
      },
      {
        label: "Volume",
        value: totalVolume > 0 ? dollars(totalVolume) : "-",
        sub:
          totalVolume > 0 ? (
            <span>
              <span className="text-up">B {dollars(stats.boughtUsd)}</span>
              <span className="mx-1 text-white/30">/</span>
              <span className="text-down">S {dollars(stats.soldUsd)}</span>
            </span>
          ) : (
            "Buy $0 / Sell $0"
          ),
      },
      {
        label: "Tracked Holdings",
        value: stats.holdingsUsd > 0 ? dollars(stats.holdingsUsd) : stats.holdingsCount > 0 ? "<$0.01" : "$0",
        tone: stats.holdingsCount > 0 ? "text-bone" : "text-white/50",
        sub: `${count(stats.holdingsCount)} ${stats.holdingsCount === 1 ? "coin" : "coins"}`,
      },
      {
        label: "Trades",
        value: count(totalTrades),
        sub: (
          <span>
            <span className="text-up">{count(stats.buys)}B</span>
            <span className="mx-1 text-white/30">/</span>
            <span className="text-down">{count(stats.sells)}S</span>
            <span className="mx-1 text-white/30">·</span>
            <span>{count(stats.coinsTraded)} {stats.coinsTraded === 1 ? "coin" : "coins"}</span>
          </span>
        ),
      },
      {
        label: "Launches / Forensics",
        value: launchHeadline,
        tone: launchTone,
        sub: `${count(madeCount)} launched · ${count(stats.earlyCount)} early · ${count(stats.hiddenSplitCount)} split`,
      },
    ];
  }, [data]);

  const totalTerminalTrades = useMemo(
    () => (data ? data.terminals.reduce((sum, item) => sum + item.count, 0) : 0),
    [data],
  );
  const totalMaskedTrades = useMemo(
    () => (data ? data.maskEvents.reduce((sum, evt) => sum + evt.count, 0) : 0),
    [data],
  );

  if (loading && !data) {
    return (
      <ExplorerShell section="Address">
        <ExplorerLoading label={`Inspecting ${short(address, 6)} on Blood SVM…`} />
      </ExplorerShell>
    );
  }

  if (error || !data) {
    return (
      <ExplorerShell section="Address">
        <ExplorerSection title="Address Lookup Unavailable">
          <ExplorerEmpty
            title="Could not load address intelligence"
            detail={error ?? "Blood SVM and fallback RPC did not return data for this address."}
            action={
              <div className="flex flex-wrap items-center justify-center gap-3">
                <button
                  type="button"
                  onClick={handleRetry}
                  className="inline-flex h-9 items-center justify-center rounded-[9px] bg-blood px-4 text-[13px] font-semibold text-white transition-colors hover:bg-[#b51a24]"
                >
                  Retry
                </button>
                <Link
                  href="/explorer"
                  className="inline-flex h-9 items-center justify-center rounded-[9px] border border-white/15 px-4 text-[13px] font-medium text-white/80 transition-colors hover:border-white/30 hover:text-white"
                >
                  Back to Explorer
                </Link>
              </div>
            }
          />
        </ExplorerSection>
      </ExplorerShell>
    );
  }

  const showScreenerAction = data.kind === "mint" || data.mintInfo !== null;
  const knownKindTag = entityKindLabel(data.labelKind);
  const isPureMint =
    data.kind === "mint" &&
    data.trades.length === 0 &&
    data.positions.length === 0 &&
    data.fundingChain.length === 0 &&
    data.fundedChildren.length === 0 &&
    data.terminals.length === 0 &&
    data.maskEvents.length === 0;

  const tabs: { id: AddressTab; label: string; shortLabel?: string; countValue: number | null }[] = isPureMint
    ? [{ id: "account", label: "Account", countValue: data.rpcTokens.length > 0 ? data.rpcTokens.length : null }]
    : [
        { id: "trades", label: "Trades", countValue: data.trades.length },
        { id: "positions", label: "Positions", countValue: data.positions.length },
        { id: "funded", label: "Funded Wallets", shortLabel: "Funded", countValue: data.fundedChildren.length },
        { id: "account", label: "Account", countValue: data.rpcTokens.length > 0 ? data.rpcTokens.length : null },
      ];
  const effectiveTab: AddressTab = tabs.some((item) => item.id === tab) ? tab : tabs[0].id;

  return (
    <ExplorerShell section="Address">
      <div className="space-y-4 sm:space-y-5">
        {/* Identity Header Card */}
        <section className="rounded-[14px] border border-white/10 bg-panel p-4 sm:p-5">
          <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[12.5px]">
                <span className="font-medium text-white/55">{KIND_TITLES[data.kind]}</span>
                {data.label && (
                  <>
                    <span aria-hidden className="text-white/25">
                      ·
                    </span>
                    <span className={`font-semibold ${entityTone(data.labelKind)}`}>{data.label}</span>
                    {knownKindTag && <span className="text-white/45">{knownKindTag}</span>}
                  </>
                )}
                {data.maker && data.maker.made > 0 && (
                  <>
                    <span aria-hidden className="text-white/25">
                      ·
                    </span>
                    <span className="tabular-nums text-white/60">
                      Creator ({count(data.maker.made)} launched
                      {data.maker.bonded > 0 ? `, ${count(data.maker.bonded)} bonded` : ""})
                    </span>
                  </>
                )}
                <span className="ml-auto hidden font-mono text-[11.5px] text-white/40 sm:inline">
                  {sourceLabel(data.source)}
                </span>
              </div>

              {data.mintInfo && (
                <div className="mt-1.5 flex flex-wrap items-baseline gap-x-2.5 gap-y-0.5">
                  <h1 className="font-display text-[24px] font-bold leading-tight tracking-[-0.03em] text-bone sm:text-[28px]">
                    {data.mintInfo.symbol}
                  </h1>
                  {data.mintInfo.name && data.mintInfo.name !== data.mintInfo.symbol && (
                    <span className="truncate text-[15px] text-white/55">{data.mintInfo.name}</span>
                  )}
                </div>
              )}

              <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1.5">
                <span
                  title={address}
                  className="min-w-0 font-mono text-[13.5px] font-medium text-bone sm:text-[15px]"
                >
                  <span className="sm:hidden">{short(address, 10)}</span>
                  <span className="hidden break-all sm:inline">{address}</span>
                </span>
                <CopyHashButton value={address} />
                <ExternalSolanaLink kind="address" value={address} className="ml-0.5" />
              </div>

              <p className="mt-1.5 font-mono text-[11px] text-white/40 sm:hidden">{sourceLabel(data.source)}</p>
            </div>

            {showScreenerAction && (
              <div className="flex shrink-0 items-center">
                <Link
                  href={`/screener/${address}`}
                  className="inline-flex h-10 w-full items-center justify-center gap-2 rounded-[10px] bg-blood px-4 text-[13.5px] font-semibold text-white transition-colors hover:bg-[#b51a24] active:translate-y-px sm:w-auto"
                >
                  <span>Open in Blood Screener</span>
                  <ArrowUpRight size={15} weight="bold" aria-hidden />
                </Link>
              </div>
            )}
          </div>
        </section>

        {/* Mint Overview Panel (only when this address is a tracked token mint) */}
        {data.mintInfo && (
          <div className="space-y-2.5">
            <ExplorerMetricStrip items={mintMetrics} />
            {(data.mintInfo.maker || data.mintInfo.pool) && (
              <div className="flex flex-wrap items-center gap-x-6 gap-y-2 rounded-[12px] border border-white/10 bg-panel px-4 py-2.5 text-[12.5px]">
                {data.mintInfo.maker && (
                  <div className="flex min-w-0 items-center gap-2">
                    <span className="text-white/50">Creator</span>
                    <Link
                      href={`/explorer/address/${data.mintInfo.maker}`}
                      title={data.mintInfo.maker}
                      className="truncate font-mono text-bone transition-colors hover:text-accent hover:underline"
                    >
                      {short(data.mintInfo.maker, 6)}
                    </Link>
                    <CopyHashButton value={data.mintInfo.maker} size={12} />
                  </div>
                )}
                {data.mintInfo.pool && (
                  <div className="flex min-w-0 items-center gap-2">
                    <span className="text-white/50">Primary Pool</span>
                    <Link
                      href={`/explorer/address/${data.mintInfo.pool}`}
                      title={data.mintInfo.pool}
                      className="truncate font-mono text-bone transition-colors hover:text-accent hover:underline"
                    >
                      {short(data.mintInfo.pool, 6)}
                    </Link>
                    <CopyHashButton value={data.mintInfo.pool} size={12} />
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {/* Wallet Telemetry Strip (hidden on pure Token Mint pages) */}
        {!isPureMint && <ExplorerMetricStrip items={telemetryMetrics} />}

        {/* SOL Funding Provenance & Terminal Attribution Row (hidden on pure Token Mint pages) */}
        {!isPureMint && (
          <div className="grid items-start gap-4 lg:grid-cols-2">
          {/* Left Card: SOL Funding Ancestry */}
          <ExplorerSection
            title="SOL Funding Ancestry"
            right={<span className="font-mono text-[11.5px] text-white/45">Zero-RPC Blood SVM</span>}
            bodyClassName="flex flex-col justify-between"
          >
            <div className="p-4">
              {data.fundingChain.length > 0 ? (
                <ol className="space-y-0">
                  {data.fundingChain.map((edge, idx) => {
                    const isLast = idx === data.fundingChain.length - 1;
                    const hopTitle = HOP_LABELS[idx] ?? `Hop ${idx + 1}`;
                    const hopKind = entityKindLabel(edge.funderKind);
                    return (
                      <li key={`${edge.funder}-${idx}`} className="relative flex gap-3 pb-4 last:pb-0">
                        {!isLast && (
                          <span
                            aria-hidden
                            className="absolute bottom-0 left-[11px] top-[22px] w-px bg-white/12"
                          />
                        )}
                        <div className="relative z-10 mt-0.5 flex size-[22px] shrink-0 items-center justify-center font-mono text-[11px] font-semibold tabular-nums text-white/55">
                          {String(idx + 1).padStart(2, "0")}
                        </div>
                        <div className="min-w-0 flex-1 border-b border-white/[0.06] pb-3.5 last:border-b-0 last:pb-0">
                          <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                            <div className="flex min-w-0 items-baseline gap-2">
                              <span className="shrink-0 text-[11.5px] font-medium text-white/45">
                                {hopTitle}
                              </span>
                              {hopKind && (
                                <span className={`shrink-0 font-mono text-[11px] font-semibold ${entityTone(edge.funderKind)}`}>
                                  {hopKind}
                                </span>
                              )}
                            </div>
                            <span className="inline-flex shrink-0 items-center gap-1 font-mono text-[12.5px] font-semibold tabular-nums text-bone">
                              <SolMark size={11} monochrome className="text-white/55" />
                              {formatSol(edge.sol)} SOL
                            </span>
                          </div>

                          <div className="mt-1 flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
                            <ExplorerFunderTag
                              address={edge.funder}
                              label={edge.funderLabel}
                              kind={edge.funderKind}
                              shortEnds={5}
                            />
                            <div className="flex shrink-0 items-center gap-2 font-mono text-[11.5px] tabular-nums text-white/45">
                              {edge.at && (
                                <span title={formatUtcTimestamp(edge.at)}>
                                  {formatRelativeAge(edge.at, now)}
                                </span>
                              )}
                              {edge.slot && (
                                <Link
                                  href={`/explorer/block/${edge.slot}`}
                                  className="transition-colors hover:text-white hover:underline"
                                >
                                  #{count(edge.slot)}
                                </Link>
                              )}
                            </div>
                          </div>
                        </div>
                      </li>
                    );
                  })}
                </ol>
              ) : (
                <div className="flex items-start gap-2.5 py-3 text-[13px] text-white/50">
                  <GitBranch size={16} weight="bold" className="mt-0.5 shrink-0 text-white/35" aria-hidden />
                  <p>
                    No incoming SOL funding edge observed in Blood SVM&apos;s live funding ring for this address.
                  </p>
                </div>
              )}
            </div>

            {data.fundedChildren.length > 0 && (
              <div className="border-t border-white/10 bg-white/[0.02] px-4 py-2.5">
                <button
                  type="button"
                  onClick={() => handleSelectTab("funded")}
                  className="group flex w-full items-center justify-between gap-2 text-left text-[12.5px] font-medium text-[#fbbf24] transition-colors hover:text-white"
                >
                  <span className="tabular-nums">
                    Funded {count(data.fundedChildren.length)} downstream{" "}
                    {data.fundedChildren.length === 1 ? "wallet" : "wallets"}
                  </span>
                  <ArrowRight
                    size={14}
                    weight="bold"
                    className="shrink-0 transition-transform group-hover:translate-x-0.5"
                    aria-hidden
                  />
                </button>
              </div>
            )}
          </ExplorerSection>

          {/* Right Card: Trading Terminals & Anti-Masking Verdict */}
          <ExplorerSection
            title="Trading Terminals & Anti-Masking"
            right={
              totalMaskedTrades > 0 ? (
                <span className="inline-flex items-center gap-1.5 font-mono text-[12px] font-semibold tabular-nums text-[#fbbf24]">
                  <SpoofMaskMark size={14} />
                  <span>{count(totalMaskedTrades)} spoofed</span>
                </span>
              ) : totalTerminalTrades > 0 ? (
                <span className="font-mono text-[12px] tabular-nums text-white/50">
                  {count(totalTerminalTrades)} attributed
                </span>
              ) : null
            }
          >
            <div className="space-y-3.5 p-4">
              {/* Caught Anti-Masking Spoofs */}
              {data.maskEvents.length > 0 && (
                <div className="space-y-2.5">
                  {data.maskEvents.map((evt, idx) => {
                    const realCode = evt.real === ORIGIN.NONE ? ORIGIN.CUSTOM_BOT : evt.real;
                    const realMeta = terminalMeta(realCode);
                    const decoyMeta = terminalMeta(evt.decoy);
                    const realName = realMeta?.name ?? "Custom Bot";
                    const decoyName = decoyMeta?.name ?? "Unknown";
                    const decoyShort = decoyMeta?.shortName ?? decoyName;
                    const proof = maskProofShort(evt.maskKind, decoyShort);

                    return (
                      <div
                        key={`${evt.real}-${evt.decoy}-${evt.maskKind}-${idx}`}
                        className="rounded-[9px] border border-[#fbbf24]/40 border-l-[3px] border-l-[#fbbf24] bg-[#fbbf24]/[0.085] px-3.5 py-2.5"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex min-w-0 items-center gap-2">
                            <SpoofMaskMark size={18} animate />
                            <span className="font-mono text-[11.5px] font-bold uppercase tracking-[0.06em] text-[#fbbf24]">
                              MASKING CAUGHT
                            </span>
                          </div>
                          <span className="shrink-0 font-mono text-[11.5px] font-semibold tabular-nums text-[#fde68a]">
                            {count(evt.count)} {evt.count === 1 ? "trade" : "trades"}
                          </span>
                        </div>

                        <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px] font-semibold text-bone">
                          <span className="inline-flex min-w-0 items-center gap-1.5">
                            <span className="font-normal text-white/55">Real:</span>
                            <TerminalGlyph code={realCode} masked size={16} />
                            <span className="truncate" style={{ color: realMeta?.color ?? "#f59e0b" }}>
                              {realName}
                            </span>
                          </span>
                          <span aria-hidden className="text-white/35">
                            →
                          </span>
                          <span className="inline-flex min-w-0 items-center gap-1.5">
                            <span className="font-normal text-white/55">Faking:</span>
                            <SpoofedTerminalMark decoyCode={evt.decoy} size={16} />
                            <span className="truncate text-[#fbbf24]">{decoyName}</span>
                          </span>
                        </div>

                        <p className="mt-1.5 text-[12px] leading-snug text-white/80">{proof}</p>
                      </div>
                    );
                  })}
                </div>
              )}

              {/* Detected Executing Terminals Breakdown */}
              {data.terminals.length > 0 ? (
                <ul className="space-y-2.5">
                  {data.terminals.map((entry) => {
                    const meta = terminalMeta(entry.code);
                    if (!meta) return null;
                    const share = totalTerminalTrades > 0 ? (entry.count / totalTerminalTrades) * 100 : 0;
                    const barColor = meta.code === ORIGIN.BLOOD ? "#d3202b" : meta.color;

                    return (
                      <li key={entry.code} className="space-y-1.5">
                        <div className="flex items-center justify-between gap-2 text-[13px]">
                          <div className="flex min-w-0 items-center gap-2">
                            <TerminalGlyph code={entry.code} masked={entry.maskedCount > 0} size={16} />
                            <span className="truncate font-semibold" style={{ color: meta.color }}>
                              {meta.name}
                            </span>
                            {entry.maskedCount > 0 && (
                              <span className="inline-flex shrink-0 items-center gap-1 font-mono text-[11px] font-semibold tabular-nums text-[#fbbf24]">
                                <SpoofMaskMark size={13} />
                                <span>{count(entry.maskedCount)} masked</span>
                              </span>
                            )}
                          </div>
                          <div className="flex shrink-0 items-baseline gap-2 font-mono text-[12px] tabular-nums">
                            <span className="text-bone">{count(entry.count)}</span>
                            <span className="w-[40px] text-right text-[11px] text-white/45">
                              {share >= 10 ? Math.round(share) : share.toFixed(1)}%
                            </span>
                          </div>
                        </div>
                        <div className="h-[4px] w-full overflow-hidden rounded-full bg-white/[0.07]">
                          <div
                            className="h-full rounded-full transition-[width] duration-300"
                            style={{
                              width: `${Math.max(3, Math.min(100, share))}%`,
                              backgroundColor: barColor,
                            }}
                          />
                        </div>
                      </li>
                    );
                  })}
                </ul>
              ) : data.maskEvents.length === 0 ? (
                <div className="py-1.5 text-[13px] text-white/60">
                  No trading terminal execution fingerprints recorded for this address yet.
                </div>
              ) : null}
            </div>
          </ExplorerSection>
        </div>
        )}

        {/* Interactive Tabbed Detail Workbench */}
        <section className="overflow-hidden rounded-[14px] border border-white/10 bg-panel">
          <div
            role="tablist"
            aria-label="Address details"
            className="flex items-center gap-0.5 overflow-x-auto border-b border-white/10 bg-white/[0.025] px-2.5 pt-1.5 [scrollbar-width:none] sm:gap-1 sm:px-3"
          >
            {tabs.map((item) => {
              const active = effectiveTab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => handleSelectTab(item.id)}
                  className={`relative flex h-9 shrink-0 items-center gap-1 whitespace-nowrap px-2.5 text-[12.5px] font-semibold transition-colors sm:gap-1.5 sm:px-3 sm:text-[13px] ${
                    active ? "text-bone" : "text-white/60 hover:text-white/90"
                  }`}
                >
                  {item.shortLabel ? (
                    <>
                      <span className="sm:hidden">{item.shortLabel}</span>
                      <span className="hidden sm:inline">{item.label}</span>
                    </>
                  ) : (
                    <span>{item.label}</span>
                  )}
                  {item.countValue !== null && (
                    <span
                      className={`font-mono text-[11px] font-medium tabular-nums sm:text-[11.5px] ${
                        active ? "text-accent" : "text-white/50"
                      }`}
                    >
                      {count(item.countValue)}
                    </span>
                  )}
                  {active && <span aria-hidden className="absolute inset-x-2 bottom-0 h-[2px] bg-blood" />}
                </button>
              );
            })}
          </div>

          <div role="tabpanel" className="min-w-0">
            {effectiveTab === "trades" && <AddressTradesTable trades={data.trades} now={now} />}
            {effectiveTab === "positions" && <AddressPositionsTable positions={data.positions} />}
            {effectiveTab === "funded" && <AddressFundedTable edges={data.fundedChildren} now={now} />}
            {effectiveTab === "account" && <AddressAccountPanel data={data} />}
          </div>
        </section>
      </div>
    </ExplorerShell>
  );
}

function AddressTradesTable({
  trades,
  now,
}: {
  trades: ExplorerAddressTrade[];
  now: number | null;
}): React.JSX.Element {
  if (trades.length === 0) {
    return (
      <ExplorerEmpty
        title="No tracked swaps yet"
        detail="Recent coin buys and sells observed by Blood SVM for this address will appear here."
      />
    );
  }

  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[660px] border-collapse text-left text-[13px] tabular-nums">
        <thead>
          <tr className="border-b border-white/10 bg-white/[0.015] text-[11.5px] font-medium text-white/50">
            <th className="px-4 py-2.5 font-medium">Time</th>
            <th className="px-3 py-2.5 font-medium">Side</th>
            <th className="px-3 py-2.5 font-medium">Token</th>
            <th className="px-3 py-2.5 text-right font-medium">SOL</th>
            <th className="px-3 py-2.5 text-right font-medium">USD</th>
            <th className="px-3 py-2.5 font-medium">Terminal</th>
            <th className="px-4 py-2.5 text-right font-medium">Tx</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-white/[0.06]">
          {trades.map((t, idx) => {
            const isSpoof = t.masked > 0 && t.masked !== t.origin;
            const desc = describeTradeOrigin(t.origin, t.masked, t.maskKind);

            return (
              <tr
                key={`${t.sig}-${idx}`}
                className={`transition-colors hover:bg-white/[0.03] ${
                  isSpoof ? "border-l-[3px] border-l-[#fbbf24] bg-[#fbbf24]/[0.075]" : ""
                }`}
              >
                <td
                  className="whitespace-nowrap px-4 py-2.5 font-mono text-[12px] text-white/55"
                  title={formatUtcTimestamp(t.at)}
                >
                  {formatRelativeAge(t.at, now)}
                </td>
                <td className="whitespace-nowrap px-3 py-2.5 font-mono text-[12px] font-semibold">
                  <span className={t.buy ? "text-up" : "text-down"}>{t.buy ? "Buy" : "Sell"}</span>
                </td>
                <td className="max-w-[160px] px-3 py-2.5">
                  <Link
                    href={`/screener/${t.mint}`}
                    title={`${t.symbol} (${t.mint})`}
                    className="block truncate font-semibold text-bone transition-colors hover:text-accent hover:underline"
                  >
                    {t.symbol}
                  </Link>
                </td>
                <td className="whitespace-nowrap px-3 py-2.5 text-right font-mono text-[12.5px] text-bone">
                  {formatSol(t.sol)}
                </td>
                <td className="whitespace-nowrap px-3 py-2.5 text-right font-mono text-[12.5px] text-white/75">
                  {dollars(t.usd)}
                </td>
                <td className="whitespace-nowrap px-3 py-2.5">
                  {desc ? (
                    <span className="inline-flex items-center gap-1.5 text-[12.5px]">
                      <TerminalOriginMark
                        origin={t.origin}
                        masked={t.masked}
                        maskKind={t.maskKind}
                        size={15}
                        showSpoofGlyph={isSpoof}
                        showDecoyLogo={isSpoof}
                      />
                      <span className="font-semibold" style={{ color: desc.real.color }}>
                        {desc.real.shortName}
                      </span>
                      {desc.isMasked && desc.masked && (
                        <span className="font-mono text-[11px] font-medium text-[#fbbf24]">
                          faking {desc.masked.shortName}
                        </span>
                      )}
                    </span>
                  ) : (
                    <span className="text-[12px] text-white/35">Direct</span>
                  )}
                </td>
                <td className="whitespace-nowrap px-4 py-2.5 text-right">
                  <Link
                    href={`/explorer/tx/${t.sig}`}
                    title={t.sig}
                    className="font-mono text-[12px] text-white/65 transition-colors hover:text-white hover:underline"
                  >
                    {short(t.sig, 6)}
                  </Link>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function AddressPositionsTable({
  positions,
}: {
  positions: ExplorerAddressPosition[];
}): React.JSX.Element {
  if (positions.length === 0) {
    return (
      <ExplorerEmpty
        title="No tracked token positions"
        detail="Tracked holdings and realized coin positions indexed by Blood SVM will appear here."
      />
    );
  }

  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[740px] border-collapse text-left text-[13px] tabular-nums">
        <thead>
          <tr className="border-b border-white/10 bg-white/[0.015] text-[11.5px] font-medium text-white/50">
            <th className="px-4 py-2.5 font-medium">Token</th>
            <th className="px-3 py-2.5 text-right font-medium">Holdings</th>
            <th className="px-3 py-2.5 text-right font-medium">Worth</th>
            <th className="px-3 py-2.5 text-right font-medium">Bought</th>
            <th className="px-3 py-2.5 text-right font-medium">Sold</th>
            <th className="px-3 py-2.5 text-right font-medium">PnL</th>
            <th className="px-3 py-2.5 text-right font-medium">Trades</th>
            <th className="px-4 py-2.5 text-right font-medium">Entry Slot</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-white/[0.06]">
          {positions.map((pos) => {
            const pnlFlat = Math.abs(pos.pnlUsd) < 0.005;
            const pnlTone = pnlFlat ? "text-white/70" : pos.pnlUsd > 0 ? "text-up" : "text-down";
            const isHiddenSplit = pos.buys === 0 && pos.received > 0;

            return (
              <tr key={pos.mint} className="transition-colors hover:bg-white/[0.03]">
                <td className="max-w-[210px] px-4 py-2.5">
                  <div className="flex min-w-0 items-baseline gap-2">
                    <Link
                      href={`/screener/${pos.mint}`}
                      title={`${pos.name} (${pos.mint})`}
                      className="truncate font-semibold text-bone transition-colors hover:text-accent hover:underline"
                    >
                      {pos.symbol}
                    </Link>
                    {pos.early && (
                      <span className="shrink-0 font-mono text-[11px] font-semibold text-accent">
                        Early
                      </span>
                    )}
                    {isHiddenSplit && (
                      <span className="shrink-0 font-mono text-[11px] font-semibold text-[#fbbf24]">
                        Split
                      </span>
                    )}
                  </div>
                  {pos.name && pos.name !== pos.symbol && (
                    <p className="truncate text-[11.5px] text-white/45">{pos.name}</p>
                  )}
                </td>
                <td className="whitespace-nowrap px-3 py-2.5 text-right font-mono text-[12.5px] text-bone">
                  {pos.amount > 0 ? amount(pos.amount) : <span className="text-white/35">0</span>}
                </td>
                <td className="whitespace-nowrap px-3 py-2.5 text-right font-mono text-[12.5px] text-bone">
                  {pos.worthUsd > 0 ? dollars(pos.worthUsd) : <span className="text-white/35">$0</span>}
                </td>
                <td className="whitespace-nowrap px-3 py-2.5 text-right font-mono text-[12.5px] text-white/70">
                  {dollars(pos.boughtUsd)}
                </td>
                <td className="whitespace-nowrap px-3 py-2.5 text-right font-mono text-[12.5px] text-white/70">
                  {dollars(pos.soldUsd)}
                </td>
                <td className={`whitespace-nowrap px-3 py-2.5 text-right font-mono text-[12.5px] font-semibold ${pnlTone}`}>
                  {formatSignedDollars(pos.pnlUsd)}
                </td>
                <td className="whitespace-nowrap px-3 py-2.5 text-right font-mono text-[12px]">
                  <span className="text-up">{count(pos.buys)}B</span>
                  <span className="mx-1 text-white/30">/</span>
                  <span className="text-down">{count(pos.sells)}S</span>
                </td>
                <td className="whitespace-nowrap px-4 py-2.5 text-right font-mono text-[12px]">
                  {pos.firstSlot ? (
                    <Link
                      href={`/explorer/block/${pos.firstSlot}`}
                      className="text-white/65 transition-colors hover:text-white hover:underline"
                    >
                      {count(pos.firstSlot)}
                    </Link>
                  ) : (
                    <span className="text-white/35">-</span>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function AddressFundedTable({
  edges,
  now,
}: {
  edges: ExplorerFundingEdge[];
  now: number | null;
}): React.JSX.Element {
  if (edges.length === 0) {
    return (
      <ExplorerEmpty
        title="No downstream funded wallets"
        detail="Wallets directly funded with SOL by this address inside Blood SVM's funding graph will appear here."
      />
    );
  }

  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[540px] border-collapse text-left text-[13px] tabular-nums">
        <thead>
          <tr className="border-b border-white/10 bg-white/[0.015] text-[11.5px] font-medium text-white/50">
            <th className="px-4 py-2.5 font-medium">Recipient Wallet</th>
            <th className="px-3 py-2.5 text-right font-medium">SOL Funded</th>
            <th className="px-3 py-2.5 text-right font-medium">Time</th>
            <th className="px-4 py-2.5 text-right font-medium">Slot</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-white/[0.06]">
          {edges.map((edge, idx) => (
            <tr key={`${edge.wallet}-${edge.slot ?? idx}-${idx}`} className="transition-colors hover:bg-white/[0.03]">
              <td className="px-4 py-2.5">
                <div className="flex items-center gap-1.5">
                  <Link
                    href={`/explorer/address/${edge.wallet}`}
                    title={edge.wallet}
                    className="font-mono text-[12.5px] text-bone transition-colors hover:text-accent hover:underline"
                  >
                    <span className="sm:hidden">{short(edge.wallet, 6)}</span>
                    <span className="hidden sm:inline">{edge.wallet}</span>
                  </Link>
                  <CopyHashButton value={edge.wallet} size={12} />
                </div>
              </td>
              <td className="whitespace-nowrap px-3 py-2.5 text-right font-mono text-[12.5px] font-semibold text-bone">
                <span className="inline-flex items-center justify-end gap-1">
                  <SolMark size={11} monochrome className="text-white/50" />
                  {formatSol(edge.sol)} SOL
                </span>
              </td>
              <td
                className="whitespace-nowrap px-3 py-2.5 text-right font-mono text-[12px] text-white/55"
                title={formatUtcTimestamp(edge.at)}
              >
                {formatRelativeAge(edge.at, now)}
              </td>
              <td className="whitespace-nowrap px-4 py-2.5 text-right font-mono text-[12px]">
                {edge.slot ? (
                  <Link
                    href={`/explorer/block/${edge.slot}`}
                    className="text-white/65 transition-colors hover:text-white hover:underline"
                  >
                    {count(edge.slot)}
                  </Link>
                ) : (
                  <span className="text-white/35">-</span>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function AddressAccountPanel({ data }: { data: ExplorerAddressData }): React.JSX.Element {
  const { account, rpcTokens } = data;

  if (!account && rpcTokens.length === 0) {
    return (
      <ExplorerEmpty
        title="No raw on-chain account state loaded"
        detail="This address currently has no active rent-bearing account entry in Blood SVM's state store or RPC response."
      />
    );
  }

  const ownerDisplayName = account ? account.ownerName ?? programLabel(account.owner) : null;

  return (
    <div className="divide-y divide-white/10">
      {account && (
        <dl className="divide-y divide-white/[0.06] text-[13px]">
          <div className="flex flex-col gap-1 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
            <dt className="text-white/50">Owner Program</dt>
            <dd className="flex min-w-0 flex-wrap items-center gap-2">
              {ownerDisplayName && <span className="font-semibold text-bone">{ownerDisplayName}</span>}
              <Link
                href={`/explorer/address/${account.owner}`}
                title={account.owner}
                className="truncate font-mono text-[12.5px] text-white/70 transition-colors hover:text-accent hover:underline"
              >
                <span className="sm:hidden">{short(account.owner, 6)}</span>
                <span className="hidden sm:inline">{account.owner}</span>
              </Link>
              <CopyHashButton value={account.owner} size={12} />
            </dd>
          </div>

          <div className="flex items-center justify-between gap-4 px-4 py-3">
            <dt className="text-white/50">Lamports</dt>
            <dd className="text-right font-mono text-[12.5px] tabular-nums text-bone">
              {count(account.lamports)}{" "}
              <span className="text-white/45">({formatSol(account.lamports / 1_000_000_000)} SOL)</span>
            </dd>
          </div>

          <div className="flex items-center justify-between gap-4 px-4 py-3">
            <dt className="text-white/50">Executable</dt>
            <dd className={`font-mono text-[12.5px] font-semibold ${account.executable ? "text-up" : "text-white/65"}`}>
              {account.executable ? "Yes" : "No"}
            </dd>
          </div>

          <div className="flex items-center justify-between gap-4 px-4 py-3">
            <dt className="text-white/50">Data Size</dt>
            <dd className="font-mono text-[12.5px] tabular-nums text-bone">
              {account.dataLen > 0 ? (
                <>
                  {size(account.dataLen)}{" "}
                  <span className="text-white/45">({count(account.dataLen)} bytes)</span>
                </>
              ) : (
                "0 B"
              )}
            </dd>
          </div>
        </dl>
      )}

      {rpcTokens.length > 0 && (
        <div>
          <div className="border-b border-white/[0.06] bg-white/[0.015] px-4 py-2 text-[12px] font-semibold text-white/65">
            SPL Token Balances ({count(rpcTokens.length)})
          </div>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[440px] border-collapse text-left text-[13px] tabular-nums">
              <thead>
                <tr className="border-b border-white/[0.06] text-[11.5px] font-medium text-white/50">
                  <th className="px-4 py-2 font-medium">Token Mint</th>
                  <th className="px-3 py-2 text-right font-medium">Balance</th>
                  <th className="px-4 py-2 text-right font-medium">Screener</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/[0.05]">
                {rpcTokens.map((tok) => (
                  <tr key={tok.mint} className="transition-colors hover:bg-white/[0.03]">
                    <td className="px-4 py-2.5">
                      <div className="flex items-center gap-1.5">
                        <Link
                          href={`/explorer/address/${tok.mint}`}
                          title={tok.mint}
                          className="font-mono text-[12.5px] text-bone transition-colors hover:text-accent hover:underline"
                        >
                          <span className="sm:hidden">{short(tok.mint, 6)}</span>
                          <span className="hidden sm:inline">{tok.mint}</span>
                        </Link>
                        <CopyHashButton value={tok.mint} size={12} />
                      </div>
                    </td>
                    <td className="whitespace-nowrap px-3 py-2.5 text-right font-mono text-[12.5px] text-bone">
                      {amount(tok.amount)}
                    </td>
                    <td className="whitespace-nowrap px-4 py-2.5 text-right">
                      <Link
                        href={`/screener/${tok.mint}`}
                        className="inline-flex items-center gap-1 text-[12px] font-medium text-accent transition-colors hover:text-white"
                      >
                        <span>Chart</span>
                        <ArrowUpRight size={12} weight="bold" aria-hidden />
                      </Link>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}
