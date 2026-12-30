"use client";

import { ArrowRight } from "@phosphor-icons/react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useState } from "react";
import { SolMark } from "@/components/icons/BrandIcons";
import { SpoofMaskMark, TerminalOriginMark } from "@/components/icons/TerminalIcons";
import {
  type ExplorerBlockRow,
  type ExplorerFundingEdge,
  type ExplorerOverviewData,
  type ExplorerTxSummary,
  keepKnown,
} from "@/lib/explorer-read";
import { count, short } from "@/lib/format";
import { age, amount, dollars } from "@/lib/money";
import {
  ExplorerEmpty,
  ExplorerFunderTag,
  type ExplorerMetricItem,
  ExplorerMetricStrip,
  ExplorerSection,
  ExplorerTxKindLabel,
} from "./ExplorerParts";
import { ExplorerSearch } from "./ExplorerSearch";

const POLL_MS = 2500;
const DESKTOP_ROW_LIMIT = 20;
const MOBILE_ROW_LIMIT = 10;

/** In a narrow panel the slot gives way first: the blocks beside it say it, too. */
const SWAP_COLS =
  "sm:grid sm:grid-cols-[60px_minmax(0,0.85fr)_74px_minmax(0,1.15fr)_34px] sm:@[496px]:grid-cols-[60px_minmax(0,0.85fr)_74px_minmax(0,1.15fr)_84px_34px] sm:items-center sm:gap-2.5";
const FUNDING_COLS =
  "sm:grid sm:grid-cols-[minmax(0,1.1fr)_14px_minmax(0,0.9fr)_74px_34px] sm:@[496px]:grid-cols-[minmax(0,1.1fr)_14px_minmax(0,0.9fr)_74px_84px_34px] sm:items-center sm:gap-2";

type ActivityTab = "swaps" | "fundings";

const known = (n: number | null) => (n === null ? "—" : count(n));

function formatSolCompact(sol: number | null): string {
  if (sol === null || !Number.isFinite(sol) || sol <= 0) return "—";
  if (sol >= 1000) return `${amount(sol)} SOL`;
  if (sol >= 10) return `${sol.toFixed(2)} SOL`;
  if (sol >= 0.01) return `${sol.toFixed(3)} SOL`;
  return `${sol.toFixed(4)} SOL`;
}

function formatAgeFromMs(atMs: number | null, nowMs: number): string {
  if (atMs === null || atMs <= 0 || nowMs <= 0) return "—";
  const diffSec = Math.max(0, Math.floor((nowMs - atMs) / 1000));
  return age(diffSec);
}

/** Polls `/api/explorer/overview` every 2.5s while the tab is visible and pauses cleanly when hidden. */
function useExplorerOverview(intervalMs = POLL_MS): {
  data: ExplorerOverviewData | null;
  nowMs: number;
  offline: boolean;
} {
  const [state, setState] = useState<{
    data: ExplorerOverviewData | null;
    nowMs: number;
    offline: boolean;
  }>({
    data: null,
    nowMs: 0,
    offline: false,
  });

  useEffect(() => {
    let stopped = false;
    let inFlight = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const schedule = () => {
      clearTimeout(timer);
      if (!stopped && !document.hidden) timer = setTimeout(poll, intervalMs);
    };

    const poll = async () => {
      if (stopped || inFlight || document.hidden) return;
      inFlight = true;
      try {
        const res = await fetch("/api/explorer/overview", {
          cache: "no-store",
          signal: AbortSignal.timeout(4500),
        });
        if (!stopped) {
          if (res.ok) {
            const next = (await res.json()) as ExplorerOverviewData;
            const now = Date.now();
            setState((prev) => ({
              data: keepKnown(next, prev.data),
              nowMs: Math.max(now, next.at || 0),
              offline: false,
            }));
          } else {
            setState((prev) => ({ ...prev, nowMs: Date.now(), offline: true }));
          }
        }
      } catch {
        if (!stopped) {
          setState((prev) => ({ ...prev, nowMs: Date.now(), offline: true }));
        }
      } finally {
        inFlight = false;
        schedule();
      }
    };

    const onVisibility = () => {
      clearTimeout(timer);
      if (!document.hidden) void poll();
    };

    document.addEventListener("visibilitychange", onVisibility);
    if (!document.hidden) void poll();

    return () => {
      stopped = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [intervalMs]);

  return state;
}

/**
 * Blood Explorer home dashboard: universal search, live 6-cell node/SVM telemetry strip,
 * latest verified blocks feed, and tabbed live swaps/spoofs + SOL fundings stream.
 */
export function ExplorerHome() {
  const { data, nowMs, offline } = useExplorerOverview(POLL_MS);
  const [userTab, setUserTab] = useState<ActivityTab | null>(null);
  const [expandBlocksMobile, setExpandBlocksMobile] = useState(false);
  const [expandActivityMobile, setExpandActivityMobile] = useState(false);

  const metrics: ExplorerMetricItem[] = useMemo(() => {
    const solSub =
      data?.solPrice !== null && data?.solPrice !== undefined
        ? `SOL $${data.solPrice.toFixed(2)}${data.nodes ? ` · ${count(data.nodes)} peers` : ""}`
        : data?.nodes
          ? `${count(data.nodes)} gossip peers`
          : "Mainnet live";

    return [
      {
        label: "Slot",
        value: data && data.slot > 0 ? count(data.slot) : "…",
        sub: solSub,
      },
      {
        label: "Solana Accounts",
        value: data ? known(data.accounts) : "…",
        sub: data?.tokenAccounts ? `${count(data.tokenAccounts)} hold tokens` : "All of them, on our server",
      },
      {
        label: "Verified Blocks",
        value: data ? known(data.passedBlocks) : "…",
        sub: data && data.missedBlocks !== null ? `missed: ${count(data.missedBlocks)}` : "Shred verification",
        tone: "text-bone",
      },
      {
        label: "Replay Speed",
        value:
          data && data.svmMeanUs
            ? `${(data.svmMeanUs / 1000).toFixed(1)} ms`
            : data
              ? "—"
              : "…",
        sub: "mean per block · sBPF",
      },
      {
        label: "Live SOL Funders",
        value: data ? known(data.svmFunders) : "…",
        sub: data ? `${count(data.fundings.length)} live edges` : "System transfers",
      },
      {
        label: "Tracked Coins / Trades",
        value: data ? known(data.svmCoins) : "…",
        sub: data && data.svmTrades !== null ? `${count(data.svmTrades)} trades priced` : "Computed from blocks",
      },
    ];
  }, [data]);

  const blocks = data?.blocks ?? [];
  const allTxs = data?.txs ?? [];
  const swapTxs = useMemo(() => allTxs.filter((tx) => tx.kind !== "funding"), [allTxs]);
  const fundings = data?.fundings ?? [];
  const spoofCount = useMemo(() => swapTxs.reduce((acc, tx) => acc + (tx.masked > 0 ? 1 : 0), 0), [swapTxs]);

  // Never highlight "Swaps & Spoofs" while silently rendering Funding rows.
  const tab: ActivityTab = userTab ?? (swapTxs.length > 0 ? "swaps" : "fundings");

  const visibleBlocks = blocks.slice(0, DESKTOP_ROW_LIMIT);
  const anyBlockActivity = useMemo(
    () => visibleBlocks.some((b) => b.births > 0 || b.swaps > 0 || b.maskedCount > 0),
    [visibleBlocks],
  );
  const visibleSwaps = swapTxs.slice(0, DESKTOP_ROW_LIMIT);
  const visibleFundings = fundings.slice(0, DESKTOP_ROW_LIMIT);

  // Side by side on a small laptop, a panel has no room for every column.
  const blockGridCols = `sm:grid sm:grid-cols-[minmax(94px,1fr)_minmax(80px,0.85fr)_44px_116px_34px] ${
    anyBlockActivity ? "sm:@[496px]:grid-cols-[minmax(94px,1fr)_minmax(80px,0.85fr)_44px_minmax(60px,0.7fr)_116px_34px]" : ""
  } sm:items-center sm:gap-2`;

  return (
    <div className="space-y-5">
      <ExplorerSearch />

      <ExplorerMetricStrip items={metrics} />

      <div className="grid items-start gap-5 lg:grid-cols-[repeat(2,minmax(0,1fr))] xl:grid-cols-[minmax(0,1fr)_minmax(0,1.25fr)]">
        {/* Left panel: Latest Verified Blocks */}
        <ExplorerSection
          title="Latest Verified Blocks"
          right={
            <span className="tabular-nums text-[12px] text-white/60">
              {data ? `${blocks.length} slots · local P2P` : "local P2P"}
            </span>
          }
        >
          {visibleBlocks.length > 0 ? (
            <div className="@container">
              {/* Desktop column header */}
              <div className={`hidden border-b border-white/10 bg-white/[0.02] px-3.5 py-2 text-[12px] font-medium text-white/60 ${blockGridCols}`}>
                <span>Slot</span>
                <span>Leader</span>
                <span className="text-right">Txs</span>
                {anyBlockActivity && <span className="hidden text-right sm:@[496px]:block">Activity</span>}
                <span className="text-right">Verify / Replay</span>
                <span className="text-right">Age</span>
              </div>

              <ul className="divide-y divide-white/[0.07]">
                {visibleBlocks.map((block, idx) => (
                  <BlockRowItem
                    key={block.slot}
                    block={block}
                    nowMs={nowMs}
                    showActivity={anyBlockActivity}
                    gridCols={blockGridCols}
                    hideOnMobile={!expandBlocksMobile && idx >= MOBILE_ROW_LIMIT}
                  />
                ))}
              </ul>

              {visibleBlocks.length > MOBILE_ROW_LIMIT && (
                <div className="border-t border-white/10 px-3.5 py-2.5 text-center sm:hidden">
                  <button
                    type="button"
                    onClick={() => setExpandBlocksMobile((prev) => !prev)}
                    className="text-[12.5px] font-semibold text-accent transition-colors hover:text-white"
                  >
                    {expandBlocksMobile
                      ? "Show fewer blocks"
                      : `Show all ${visibleBlocks.length} blocks`}
                  </button>
                </div>
              )}
            </div>
          ) : (
            <ExplorerEmpty
              title={offline || data ? "The blocks cannot be read right now" : "…"}
              detail={offline || data ? undefined : "New Solana blocks appear here the moment our node verifies their shreds."}
            />
          )}
        </ExplorerSection>

        {/* Right panel: Live Blood Activity */}
        <ExplorerSection
          title="Live Blood Activity"
          right={
            <div
              role="tablist"
              aria-label="Live activity stream"
              className="inline-flex items-center rounded-[8px] border border-white/10 bg-ink p-0.5"
            >
              <button
                type="button"
                role="tab"
                aria-selected={tab === "swaps"}
                onClick={() => setUserTab("swaps")}
                className={`inline-flex items-center rounded-[6px] px-2.5 py-1 text-[12px] font-semibold transition-colors ${
                  tab === "swaps"
                    ? "bg-well text-bone"
                    : "text-white/55 hover:text-white/90"
                }`}
              >
                <span>Swaps &amp; Spoofs</span>
                {swapTxs.length > 0 && (
                  <span className="ml-1.5 font-mono text-[12px] text-white/55 tabular-nums">
                    {swapTxs.length}
                  </span>
                )}
                {spoofCount > 0 && (
                  <span className="ml-1.5 inline-flex items-center gap-0.5 font-mono text-[12px] font-semibold text-[#fbbf24] tabular-nums">
                    <SpoofMaskMark size={12} />
                    <span>{spoofCount}</span>
                  </span>
                )}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === "fundings"}
                onClick={() => setUserTab("fundings")}
                className={`inline-flex items-center rounded-[6px] px-2.5 py-1 text-[12px] font-semibold transition-colors ${
                  tab === "fundings"
                    ? "bg-well text-bone"
                    : "text-white/55 hover:text-white/90"
                }`}
              >
                SOL Fundings
                {fundings.length > 0 && (
                  <span className="ml-1.5 font-mono text-[12px] text-white/55 tabular-nums">
                    {fundings.length}
                  </span>
                )}
              </button>
            </div>
          }
        >
          {tab === "swaps" ? (
            visibleSwaps.length > 0 ? (
              <div className="@container">
                <div className={`hidden border-b border-white/10 bg-white/[0.02] px-3.5 py-2 text-[12px] font-medium text-white/60 ${SWAP_COLS}`}>
                  <span>Kind</span>
                  <span>Token</span>
                  <span className="text-right">Amount</span>
                  <span className="pl-1">Trader</span>
                  <span className="hidden text-right sm:@[496px]:block">Slot</span>
                  <span className="text-right">Age</span>
                </div>
                <ul className="divide-y divide-white/[0.07]">
                  {visibleSwaps.map((tx, idx) => (
                    <ActivityTxRow
                      key={tx.sig}
                      tx={tx}
                      nowMs={nowMs}
                      hideOnMobile={!expandActivityMobile && idx >= MOBILE_ROW_LIMIT}
                    />
                  ))}
                </ul>
                {visibleSwaps.length > MOBILE_ROW_LIMIT && (
                  <div className="border-t border-white/10 px-3.5 py-2.5 text-center sm:hidden">
                    <button
                      type="button"
                      onClick={() => setExpandActivityMobile((prev) => !prev)}
                      className="text-[12.5px] font-semibold text-accent transition-colors hover:text-white"
                    >
                      {expandActivityMobile ? "Show fewer swaps" : `Show all ${visibleSwaps.length} swaps`}
                    </button>
                  </div>
                )}
              </div>
            ) : (
              <ExplorerEmpty
                title={offline || data ? "The trades cannot be read right now" : "…"}
                detail={offline || data ? undefined : "Buys, sells, launches, and caught terminal-masking spoofs of the newest blocks, straight from Blood SVM."}
                action={
                  fundings.length > 0 ? (
                    <button
                      type="button"
                      onClick={() => setUserTab("fundings")}
                      className="inline-flex h-8 items-center rounded-[8px] border border-white/15 px-3 text-[12.5px] font-medium text-white/85 transition-colors hover:border-white/30 hover:text-white"
                    >
                      View {fundings.length} live SOL fundings
                    </button>
                  ) : undefined
                }
              />
            )
          ) : visibleFundings.length > 0 ? (
            <div className="@container">
              <div className={`hidden border-b border-white/10 bg-white/[0.02] px-3.5 py-2 text-[12px] font-medium text-white/60 ${FUNDING_COLS}`}>
                <span>Funder</span>
                <span aria-hidden />
                <span>Recipient</span>
                <span className="text-right">SOL</span>
                <span className="hidden text-right sm:@[496px]:block">Slot</span>
                <span className="text-right">Age</span>
              </div>
              <ul className="divide-y divide-white/[0.07]">
                {visibleFundings.map((edge, idx) => (
                  <FundingRow
                    key={`${edge.funder}-${edge.wallet}-${edge.slot ?? idx}`}
                    edge={edge}
                    nowMs={nowMs}
                    hideOnMobile={!expandActivityMobile && idx >= MOBILE_ROW_LIMIT}
                  />
                ))}
              </ul>
              {visibleFundings.length > MOBILE_ROW_LIMIT && (
                <div className="border-t border-white/10 px-3.5 py-2.5 text-center sm:hidden">
                  <button
                    type="button"
                    onClick={() => setExpandActivityMobile((prev) => !prev)}
                    className="text-[12.5px] font-semibold text-accent transition-colors hover:text-white"
                  >
                    {expandActivityMobile ? "Show fewer fundings" : `Show all ${visibleFundings.length} fundings`}
                  </button>
                </div>
              )}
            </div>
          ) : (
            <ExplorerEmpty
              title={offline || data ? "The SOL transfers cannot be read right now" : "…"}
              detail={offline || data ? undefined : "Incoming SOL transfers from exchanges, bridges, mixers, and wallets appear here in real time."}
            />
          )}
        </ExplorerSection>
      </div>
    </div>
  );
}

/** One row in the Latest Verified Blocks feed. Clicking opens `/explorer/block/<slot>`, while Leader links to `/explorer/address/<leader>`. */
function BlockRowItem({
  block,
  nowMs,
  showActivity,
  gridCols,
  hideOnMobile,
}: {
  block: ExplorerBlockRow;
  nowMs: number;
  showActivity: boolean;
  gridCols: string;
  hideOnMobile: boolean;
}) {
  const router = useRouter();
  const verifyText = block.lateMs !== null ? `${count(block.lateMs)}ms` : "—";
  const replayText = block.execUs !== null ? `${(block.execUs / 1000).toFixed(1)}ms` : null;
  const ageText = formatAgeFromMs(block.at, nowMs);

  const hasActivity = block.births > 0 || block.swaps > 0 || block.maskedCount > 0;
  const leaderTitle = block.leader
    ? `${block.leader}${block.leaderName ? ` (${block.leaderName})` : ""}`
    : undefined;

  const handleRowClick = (event: React.MouseEvent<HTMLLIElement>) => {
    const target = event.target as HTMLElement | null;
    if (target?.closest("a, button")) return;
    router.push(`/explorer/block/${block.slot}`);
  };

  return (
    <li
      onClick={handleRowClick}
      className={`${hideOnMobile ? "hidden sm:grid" : "block"} cursor-pointer px-3.5 py-2.5 transition-colors hover:bg-blood/[0.1] ${gridCols} sm:py-2.5 ${
        block.maskedCount > 0 ? "border-l-[3px] border-l-[#fbbf24] bg-[#fbbf24]/[0.055] pl-[11px]" : ""
      }`}
    >
      {/* Mobile stacked layout / Desktop Col 1: Slot */}
      <div className="flex items-center justify-between gap-2 sm:block sm:min-w-0">
        <Link
          href={`/explorer/block/${block.slot}`}
          className="block truncate font-mono text-[13px] font-semibold tabular-nums text-bone transition-colors hover:text-accent"
        >
          {count(block.slot)}
        </Link>
        <span className="font-mono text-[12px] tabular-nums text-white/55 sm:hidden">{ageText}</span>
      </div>

      {/* Mobile secondary meta row */}
      <div className="mt-1 flex items-center justify-between gap-2 text-[12px] text-white/60 sm:hidden">
        <span className="flex min-w-0 items-center gap-1.5 font-mono">
          {block.leader ? (
            <Link
              href={`/explorer/address/${block.leader}`}
              title={leaderTitle}
              className="truncate text-white/80 transition-colors hover:text-accent hover:underline"
            >
              {short(block.leader, 4)}
            </Link>
          ) : (
            <span className="text-white/40">—</span>
          )}
          {block.txCount !== null && <span className="shrink-0 text-white/55">· {count(block.txCount)} txs</span>}
        </span>
        <span className="shrink-0 whitespace-nowrap font-mono tabular-nums text-white/75">
          {verifyText}
          {replayText ? ` / ${replayText}` : ""}
        </span>
      </div>

      {/* Mobile activity strip if present */}
      {hasActivity && (
        <div className="mt-1 flex items-center gap-2.5 font-mono text-[12px] tabular-nums sm:hidden">
          {block.births > 0 && <span className="text-[#fbbf24]">{block.births}L</span>}
          {block.swaps > 0 && <span className="text-white/80">{block.swaps}S</span>}
          {block.maskedCount > 0 && (
            <span className="inline-flex items-center gap-1 font-semibold text-[#fbbf24]">
              <SpoofMaskMark size={13} />
              {block.maskedCount}
            </span>
          )}
        </div>
      )}

      {/* Desktop Col 2: Leader */}
      {block.leader ? (
        <Link
          href={`/explorer/address/${block.leader}`}
          title={leaderTitle}
          className="hidden min-w-0 truncate font-mono text-[12px] text-white/80 transition-colors hover:text-accent hover:underline sm:block"
        >
          {short(block.leader, 4)}
        </Link>
      ) : (
        <span className="hidden min-w-0 truncate font-mono text-[12px] text-white/35 sm:block">—</span>
      )}

      {/* Desktop Col 3: Txs */}
      <span className="hidden text-right font-mono text-[12px] tabular-nums text-white/85 sm:block">
        {block.txCount !== null ? count(block.txCount) : "—"}
      </span>

      {/* Desktop Col 4: Activity (only when live blocks carry coin/spoof activity) */}
      {showActivity && (
        <span className="hidden items-center justify-end gap-1.5 font-mono text-[12px] tabular-nums sm:@[496px]:flex">
          {hasActivity ? (
            <>
              {block.births > 0 && (
                <span title={`${block.births} token launches`} className="text-[#fbbf24]">
                  {block.births}L
                </span>
              )}
              {block.swaps > 0 && (
                <span title={`${block.swaps} coin swaps`} className="text-white/85">
                  {block.swaps}S
                </span>
              )}
              {block.maskedCount > 0 && (
                <span
                  title={`${block.maskedCount} caught anti-masking spoofs`}
                  className="inline-flex items-center gap-1 font-semibold text-[#fbbf24]"
                >
                  <SpoofMaskMark size={13} />
                  {block.maskedCount}
                </span>
              )}
            </>
          ) : (
            <span className="text-white/35">—</span>
          )}
        </span>
      )}

      {/* Desktop Col 5: Verify / Replay (guaranteed unclipped) */}
      <span
        title={
          replayText
            ? `Verified in ${verifyText} · sBPF replayed in ${replayText}`
            : `Verified in ${verifyText}`
        }
        className="hidden whitespace-nowrap text-right font-mono text-[12px] tabular-nums text-white/75 sm:block"
      >
        {verifyText}
        {replayText && <span className="text-white/50"> / {replayText}</span>}
      </span>

      {/* Desktop Col 6: Age */}
      <span className="hidden text-right font-mono text-[12px] tabular-nums text-white/55 sm:block">
        {ageText}
      </span>
    </li>
  );
}

/** One row in the Swaps & Spoofs live activity tab. */
function ActivityTxRow({
  tx,
  nowMs,
  hideOnMobile,
}: {
  tx: ExplorerTxSummary;
  nowMs: number;
  hideOnMobile: boolean;
}) {
  const router = useRouter();
  const isSpoof = tx.masked > 0;
  const ageText = formatAgeFromMs(tx.at, nowMs);
  const amountLabel =
    tx.usd !== null && tx.usd > 0
      ? dollars(tx.usd)
      : tx.sol !== null && tx.sol > 0
        ? formatSolCompact(tx.sol)
        : "—";

  const handleRowClick = (event: React.MouseEvent<HTMLLIElement>) => {
    const target = event.target as HTMLElement | null;
    if (target?.closest("a, button")) return;
    router.push(`/explorer/tx/${tx.sig}`);
  };

  return (
    <li
      onClick={handleRowClick}
      className={`${hideOnMobile ? "hidden sm:grid" : ""} cursor-pointer px-3.5 py-2.5 transition-colors hover:bg-blood/[0.1] ${SWAP_COLS} ${
        isSpoof ? "border-l-[3px] border-l-[#fbbf24] bg-[#fbbf24]/[0.075] pl-[11px]" : ""
      }`}
    >
      {/* Mobile top row / Desktop Col 1: Kind */}
      <div className="flex items-center justify-between gap-2 sm:block">
        <div className="flex items-center gap-2">
          <Link href={`/explorer/tx/${tx.sig}`} className="hover:underline">
            <ExplorerTxKindLabel kind={tx.kind} />
          </Link>
          <span className="truncate text-[12.5px] font-semibold text-bone sm:hidden">
            {tx.symbol ?? (tx.mint ? short(tx.mint, 4) : short(tx.sig, 5))}
          </span>
        </div>
        <div className="flex items-center gap-2 font-mono text-[12px] tabular-nums sm:hidden">
          <span className="font-semibold text-bone">{amountLabel}</span>
          <span className="text-white/55">{ageText}</span>
        </div>
      </div>

      {/* Mobile bottom row */}
      <div className="mt-1 flex items-center justify-between gap-2 text-[12px] sm:hidden">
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
            <Link
              href={`/explorer/address/${tx.signer}`}
              className="truncate font-mono text-white/70 hover:text-white"
            >
              {short(tx.signer, 4)}
            </Link>
          ) : (
            <span className="font-mono text-white/35">—</span>
          )}
        </div>
        {tx.slot !== null && (
          <Link
            href={`/explorer/block/${tx.slot}`}
            className="shrink-0 font-mono tabular-nums text-white/55 hover:text-white"
          >
            #{count(tx.slot)}
          </Link>
        )}
      </div>

      {/* Desktop Col 2: Token */}
      <div className="hidden min-w-0 sm:block">
        {tx.mint ? (
          <Link
            href={`/explorer/address/${tx.mint}`}
            title={tx.mint}
            className="block truncate text-[13px] font-semibold text-bone transition-colors hover:text-accent"
          >
            {tx.symbol ?? short(tx.mint, 4)}
          </Link>
        ) : (
          <Link
            href={`/explorer/tx/${tx.sig}`}
            className="block truncate font-mono text-[12px] text-white/70 hover:text-white"
          >
            {short(tx.sig, 5)}
          </Link>
        )}
      </div>

      {/* Desktop Col 3: Amount (dedicated right-aligned track, never glued to Trader) */}
      <span className="hidden whitespace-nowrap text-right font-mono text-[12px] font-medium tabular-nums text-white/90 sm:block">
        {amountLabel}
      </span>

      {/* Desktop Col 4: Trader + Terminal / Spoof mark */}
      <div className="hidden min-w-0 items-center gap-1.5 pl-1 sm:flex">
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
            className="truncate font-mono text-[12px] text-white/70 transition-colors hover:text-white"
          >
            {short(tx.signer, 4)}
          </Link>
        ) : (
          <span className="font-mono text-[12px] text-white/35">—</span>
        )}
      </div>

      {/* Desktop Col 5: Slot */}
      <div className="hidden text-right sm:@[496px]:block">
        {tx.slot !== null ? (
          <Link
            href={`/explorer/block/${tx.slot}`}
            className="font-mono text-[12px] tabular-nums text-white/60 transition-colors hover:text-white"
          >
            {count(tx.slot)}
          </Link>
        ) : (
          <span className="font-mono text-[12px] text-white/35">—</span>
        )}
      </div>

      {/* Desktop Col 6: Age */}
      <span className="hidden text-right font-mono text-[12px] tabular-nums text-white/55 sm:block">
        {ageText}
      </span>
    </li>
  );
}

/** One row in the SOL Fundings live activity tab. */
function FundingRow({
  edge,
  nowMs,
  hideOnMobile,
}: {
  edge: ExplorerFundingEdge;
  nowMs: number;
  hideOnMobile: boolean;
}) {
  const ageText = formatAgeFromMs(edge.at, nowMs);
  const solText =
    edge.sol >= 100
      ? edge.sol.toFixed(1)
      : edge.sol >= 1
        ? edge.sol.toFixed(2)
        : edge.sol.toFixed(3);

  return (
    <li className={`${hideOnMobile ? "hidden sm:grid" : ""} px-3.5 py-2.5 transition-colors hover:bg-blood/[0.08] ${FUNDING_COLS}`}>
      {/* Mobile layout */}
      <div className="flex items-center justify-between gap-2 sm:hidden">
        <div className="min-w-0 flex-1">
          <ExplorerFunderTag
            address={edge.funder}
            label={edge.funderLabel}
            kind={edge.funderKind}
            shortEnds={4}
          />
        </div>
        <span className="inline-flex shrink-0 items-center gap-1 font-mono text-[12px] font-semibold tabular-nums text-bone">
          <SolMark size={11} />
          {solText}
        </span>
      </div>

      <div className="mt-1 flex items-center justify-between gap-2 text-[12px] sm:hidden">
        <span className="inline-flex min-w-0 items-center gap-1.5 text-white/55">
          <ArrowRight size={11} weight="bold" aria-hidden className="shrink-0 text-white/35" />
          <Link
            href={`/explorer/address/${edge.wallet}`}
            className="truncate font-mono text-white/75 hover:text-white"
          >
            {short(edge.wallet, 4)}
          </Link>
        </span>
        <span className="shrink-0 font-mono tabular-nums text-white/45">
          {edge.slot !== null ? `#${count(edge.slot)} · ` : ""}
          {ageText}
        </span>
      </div>

      {/* Desktop Col 1: Funder */}
      <div className="hidden min-w-0 sm:block">
        <ExplorerFunderTag
          address={edge.funder}
          label={edge.funderLabel}
          kind={edge.funderKind}
          shortEnds={4}
        />
      </div>

      {/* Desktop Col 2: Arrow */}
      <span aria-hidden className="hidden justify-center text-white/35 sm:flex">
        <ArrowRight size={12} weight="bold" />
      </span>

      {/* Desktop Col 3: Recipient */}
      <div className="hidden min-w-0 sm:block">
        <Link
          href={`/explorer/address/${edge.wallet}`}
          title={edge.wallet}
          className="block truncate font-mono text-[12px] text-white/80 transition-colors hover:text-white"
        >
          {short(edge.wallet, 4)}
        </Link>
      </div>

      {/* Desktop Col 4: SOL */}
      <span className="hidden items-center justify-end gap-1 font-mono text-[12px] font-semibold tabular-nums text-bone sm:flex">
        <SolMark size={11} />
        {solText}
      </span>

      {/* Desktop Col 5: Slot */}
      <div className="hidden text-right sm:@[496px]:block">
        {edge.slot !== null ? (
          <Link
            href={`/explorer/block/${edge.slot}`}
            className="font-mono text-[12px] tabular-nums text-white/55 transition-colors hover:text-white"
          >
            {count(edge.slot)}
          </Link>
        ) : (
          <span className="font-mono text-[12px] text-white/30">—</span>
        )}
      </div>

      {/* Desktop Col 6: Age */}
      <span className="hidden text-right font-mono text-[12px] tabular-nums text-white/45 sm:block">
        {ageText}
      </span>
    </li>
  );
}
