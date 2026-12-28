"use client";

import { ArrowLeft, SidebarSimple } from "@phosphor-icons/react";
import { type RefObject, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { DROP } from "@/lib/art";
import { plain } from "@/lib/format";
import { amountOf, useHoldings } from "@/lib/holdings";
import type { LaunchPage } from "@/lib/launch";
import { type Market, useMarket, useSol } from "@/lib/market";
import { price } from "@/lib/money";
import { type SafetyReport, useChecked, useMaker, usePoolsOf } from "@/lib/more";
import type { Maker, Pools as AllPools } from "@/lib/more-read";
import {
  computeHoldersBenchmarks,
  computeWalletPosition,
  type WalletPosition,
} from "@/lib/position";
import { type Token, toNumber } from "@/lib/token";
import { useTraders } from "@/lib/traders";
import { type Trade, type Trades as TradesPage, useTrades, useTradesOf } from "@/lib/trades";
import { openWalletDialog, wallet } from "@/lib/wallet";
import { ButtonLink } from "../Button";
import { Pixels } from "../Pixels";
import { Chart } from "./Chart";
import { ClusterMap, EMPTY_FORENSICS } from "./ClusterMap";
import { DevTokensTab } from "./DevTokensTab";
import { EarlyBuyers } from "./EarlyBuyers";
import { Figures } from "./Figures";
import { Head } from "./Head";
import { Holders } from "./Holders";
import { About, Info } from "./Info";
import { LiveTape } from "./LiveTape";
import { many } from "./parts";
import { usePlace } from "./pool";
import { Pools } from "./Pools";
import { PositionsTab } from "./PositionsTab";
import { Safety } from "./Safety";
import { Tape } from "./Tape";
import { type QuickOrder, TradeBox } from "./TradeBox";
import { Traders } from "./Traders";
import { EVERY, type Kind, Kinds, Trades } from "./Trades";

/** Blood 3-column coin trading terminal: header strip, candles + live tape + execution rail, and workbench tabs. */
export function CoinPage({ mint }: { mint: string }) {
  const market = useMarket([mint]).get(mint) ?? null;
  const token = useToken(mint, market);
  const sol = useSol();
  const place = usePlace(mint);
  const pools = usePoolsOf(mint);
  const safety = useChecked(mint);
  const tradesPage = useTrades(mint);
  const traders = useTraders(mint);
  const makerHistory = useMaker(market?.maker ?? null);

  const { address: walletAddress } = wallet.use();
  const connected = Boolean(walletAddress);
  const holdings = useHoldings();
  const myTrades = useTradesOf(mint, walletAddress);

  const [tab, setTab] = useState<Tab>("trades");
  const [kind, setKind] = useState<Kind>(EVERY);
  const [who, setWho] = useState<string | null>(null);
  const [ath, setAth] = useState<number | null>(null);
  const [quickOrder, setQuickOrder] = useState<QuickOrder | null>(null);
  const [showTape, setShowTape] = useState(true);

  const tablesRef = useRef<HTMLElement>(null);
  const tradeRef = useRef<HTMLDivElement>(null);

  // Reset per-coin transient terminal state when switching mints.
  useEffect(() => {
    setAth(null);
    setQuickOrder(null);
    setWho(null);
    setKind(EVERY);
  }, [mint]);

  const holdingTokens = useMemo(() => {
    if (!connected) return 0;
    if (token) {
      const units = amountOf(holdings, token);
      return units !== null ? toNumber(units, token.decimals) : 0;
    }
    const held = holdings.tokens.find((one) => one.mint === mint);
    return held ? toNumber(held.amount, held.decimals) : 0;
  }, [connected, holdings, token, mint]);

  const position = useMemo(
    () =>
      computeWalletPosition({
        trades: connected ? myTrades : null,
        holdingTokens,
        priceUsd: market?.price ?? token?.price ?? null,
        solUsd: sol,
        supply: market?.supply ?? null,
      }),
    [connected, myTrades, holdingTokens, market?.price, token?.price, sol, market?.supply],
  );

  const benchmarks = useMemo(() => computeHoldersBenchmarks(traders), [traders]);

  const symbol = plain(market?.symbol ?? token?.symbol ?? "", 20);
  useTitle(
    symbol && market?.price != null ? `${symbol} ${price(market.price)}, Blood Client` : null,
  );

  const scrollToRef = (ref: RefObject<HTMLElement | null>) => {
    const reduced =
      typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
    ref.current?.scrollIntoView({ behavior: reduced ? "auto" : "smooth", block: "start" });
  };

  const openTab = useCallback((next: Tab) => {
    setTab(next);
    scrollToRef(tablesRef);
  }, []);

  const openClusters = useCallback(() => {
    openTab("clusters");
  }, [openTab]);

  const pickWallet = useCallback((walletAddr: string) => {
    setWho(walletAddr);
    setKind(EVERY);
    setTab("trades");
    scrollToRef(tablesRef);
  }, []);

  const handleQuickSell = useCallback((pct: number) => {
    setQuickOrder((prev) => ({
      side: "sell",
      pct,
      nonce: (prev?.nonce ?? 0) + 1,
    }));
    if (typeof matchMedia === "function" && matchMedia("(max-width: 1279px)").matches) {
      scrollToRef(tradeRef);
    }
  }, []);

  if (token === null && !market) return <NoCoin mint={mint} />;

  const desktopGrid = showTape
    ? "xl:grid-cols-[minmax(0,1fr)_284px_368px] 2xl:grid-cols-[minmax(0,1fr)_300px_376px] xl:[grid-template-areas:'chart_tape_side''tables_tables_side']"
    : "xl:grid-cols-[minmax(0,1fr)_368px] 2xl:grid-cols-[minmax(0,1fr)_376px] xl:[grid-template-areas:'chart_side''tables_side']";

  const handleMobileAction = (side: "buy" | "sell") => {
    setQuickOrder((prev) => ({
      side,
      nonce: (prev?.nonce ?? 0) + 1,
    }));
    scrollToRef(tradeRef);
  };

  return (
    <main className="wrap !max-w-[1760px] pt-3 max-xl:pb-20 sm:pt-4">
      <div className="mb-3.5">
        <Head
          mint={mint}
          market={market}
          token={token ?? null}
          place={place}
          pools={pools}
          ath={ath}
          safety={safety}
        />
      </div>

      <div
        className={`grid grid-cols-[minmax(0,1fr)] gap-3.5 [grid-template-areas:'chart''trade''figures''safety''tables''info'] lg:grid-cols-[minmax(0,1fr)_348px] lg:grid-rows-[auto_1fr] lg:[grid-template-areas:'chart_side''tables_side'] ${desktopGrid}`}
      >
        {/* Candles chart */}
        <div className="card h-[440px] min-w-0 overflow-hidden [grid-area:chart] sm:h-[520px] xl:h-[clamp(520px,58vh,680px)]">
          <Chart
            mint={mint}
            market={market}
            sol={sol}
            safety={safety}
            myAvgBuy={position.avgBuyPrice}
            topHoldersAvgBuy={benchmarks.avgBuyPrice}
            topHoldersAvgSell={benchmarks.avgSellPrice}
            onAth={setAth}
          />
        </div>

        {/* Dedicated live trade tape rail on desktop viewports (>= 1280px) */}
        {showTape && (
          <div className="card hidden min-w-0 overflow-hidden xl:block xl:h-[clamp(520px,58vh,680px)] xl:[grid-area:tape]">
            <LiveTape
              mint={mint}
              page={tradesPage}
              market={market}
              sol={sol}
              safety={safety}
              myWallet={walletAddress}
              onPickWallet={pickWallet}
            />
          </div>
        )}

        {/* Right execution & telemetry rail: TradeBox first above the fold, then Figures, Safety, Info, About */}
        <div className="contents lg:flex lg:flex-col lg:gap-3.5 lg:[grid-area:side]">
          <div ref={tradeRef} className="min-w-0 scroll-mt-4 max-lg:[grid-area:trade]">
            {token ? (
              <TradeBox
                token={token}
                market={market}
                sol={sol}
                position={position}
                quickOrder={quickOrder}
                onOpenPosition={() => openTab("position")}
              />
            ) : (
              <div className="card h-[380px] bg-panel" />
            )}
          </div>

          <div className="min-w-0 max-lg:[grid-area:figures]">
            <Figures market={market} pools={pools} sol={sol} />
          </div>

          <div className="min-w-0 max-lg:[grid-area:safety]">
            <Safety mint={mint} market={market} onOpenClusters={openClusters} />
          </div>

          <div className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-3.5 max-lg:[grid-area:info]">
            <Info mint={mint} market={market} place={place} safety={safety} />
            <About mint={mint} name={symbol} />
          </div>
        </div>

        {/* Bottom multi-tab workbench */}
        <Tables
          mint={mint}
          symbol={symbol}
          market={market}
          pools={pools}
          safety={safety}
          tradesPage={tradesPage}
          makerHistory={makerHistory}
          connected={connected}
          walletAddress={walletAddress}
          position={position}
          myTrades={myTrades}
          tab={tab}
          onTab={setTab}
          kind={kind}
          onKind={setKind}
          who={who}
          onWho={setWho}
          showTape={showTape}
          onToggleTape={() => setShowTape((open) => !open)}
          onQuickSell={handleQuickSell}
          sectionRef={tablesRef}
        />
      </div>

      {/* Sticky mobile quick-trade bar so Buy / Sell is always reachable above the fold */}
      <div className="fixed inset-x-0 bottom-0 z-40 grid grid-cols-2 gap-2 border-t border-white/12 bg-[#0d0d0e]/95 px-3 py-2.5 backdrop-blur xl:hidden">
        <button
          type="button"
          onClick={() => handleMobileAction("buy")}
          className="flex h-11 items-center justify-center rounded-[10px] border border-up/45 bg-up/15 text-[15px] font-semibold text-up transition-colors hover:bg-up/25"
        >
          Buy {symbol || "coin"}
        </button>
        <button
          type="button"
          onClick={() => handleMobileAction("sell")}
          className="flex h-11 items-center justify-center rounded-[10px] bg-blood text-[15px] font-semibold text-white transition-colors hover:bg-[#b51a24]"
        >
          Sell {symbol || "coin"}
        </button>
      </div>
    </main>
  );
}

const TABS = [
  ["trades", "Trades"],
  ["position", "Position"],
  ["holders", "Holders"],
  ["traders", "Top traders"],
  ["early", "Early buyers"],
  ["clusters", "Clusters"],
  ["dev", "Dev tokens"],
  ["pools", "Pools"],
  ["blocks", "In the blocks"],
] as const;
type Tab = (typeof TABS)[number][0];

function Tables({
  mint,
  symbol,
  market,
  pools,
  safety,
  tradesPage,
  makerHistory,
  connected,
  walletAddress,
  position,
  myTrades,
  tab,
  onTab,
  kind,
  onKind,
  who,
  onWho,
  showTape,
  onToggleTape,
  onQuickSell,
  sectionRef,
}: {
  mint: string;
  symbol: string;
  market: Market | null;
  pools: AllPools | null;
  safety: SafetyReport | null;
  tradesPage: TradesPage;
  makerHistory: Maker | null;
  connected: boolean;
  walletAddress: string | null;
  position: WalletPosition;
  myTrades: Trade[] | null;
  tab: Tab;
  onTab: (tab: Tab) => void;
  kind: Kind;
  onKind: (kind: Kind) => void;
  who: string | null;
  onWho: (wallet: string | null) => void;
  showTape: boolean;
  onToggleTape: () => void;
  onQuickSell: (pct: number) => void;
  sectionRef: RefObject<HTMLElement | null>;
}) {
  const earlyCount = useMemo(() => {
    const nodes = safety?.forensics?.nodes;
    if (!nodes) return null;
    const count = nodes.filter((node) => node.slotDelta !== null).length;
    return count > 0 ? count : null;
  }, [safety]);

  const counts: Partial<Record<Tab, number | null>> = {
    holders: market?.holders ?? null,
    early: earlyCount,
    clusters: safety?.forensics?.clusters.length || null,
    dev: makerHistory && makerHistory.made > 0 ? makerHistory.made : null,
    pools: pools && pools.pools.length > 0 ? pools.pools.length : null,
  };

  /** Filter trades tab to one wallet's activity on this coin. */
  const showWallet = (walletAddr: string) => {
    onWho(walletAddr);
    onKind(EVERY);
    onTab("trades");
  };

  return (
    <section
      ref={sectionRef}
      aria-label="Trades, positions, holders, and forensics"
      className="card flex h-[540px] min-w-0 scroll-mt-4 flex-col overflow-hidden [grid-area:tables] sm:h-[580px] xl:h-[600px]"
    >
      <div className="flex flex-wrap items-center justify-between gap-x-2.5 gap-y-2 border-b border-white/10 p-2">
        <div className="flex max-w-full gap-0.5 overflow-x-auto rounded-[10px] bg-white/[0.08] p-1 [scrollbar-width:none] max-xl:[mask-image:linear-gradient(to_right,black_92%,transparent)]">
          {TABS.map(([id, name]) => {
            const active = id === tab;
            const hasHoldingDot = id === "position" && connected && position.hasPosition;
            return (
              <button
                key={id}
                type="button"
                onClick={() => onTab(id)}
                aria-pressed={active}
                className={`inline-flex h-8 shrink-0 items-center whitespace-nowrap rounded-[7px] px-2.5 text-[13px] font-semibold transition-colors ${
                  active ? "bg-blood text-white" : "text-white/70 hover:text-white"
                }`}
              >
                {name}
                {hasHoldingDot && (
                  <span
                    aria-hidden
                    className={`ml-1.5 size-1.5 shrink-0 rounded-full ${
                      position.holdingTokens > 0
                        ? active
                          ? "bg-white"
                          : "bg-up"
                        : active
                          ? "bg-white/75"
                          : "bg-white/45"
                    }`}
                  />
                )}
                {counts[id] != null && (
                  <span className="ml-1.5 font-medium tabular-nums opacity-75 max-sm:hidden">
                    {many(counts[id])}
                  </span>
                )}
              </button>
            );
          })}
        </div>

        <div className="flex items-center gap-2">
          {tab === "trades" && <Kinds kind={kind} onKind={onKind} />}
          <button
            type="button"
            onClick={onToggleTape}
            aria-pressed={showTape}
            title={showTape ? "Hide live trade tape rail" : "Show live trade tape rail"}
            className={`hidden h-8 items-center gap-1.5 rounded-[9px] border px-2.5 text-[13px] font-semibold transition-colors xl:inline-flex ${
              showTape
                ? "border-accent/55 bg-[#2b070c] text-white hover:border-accent"
                : "border-white/15 bg-transparent text-white/60 hover:border-white/30 hover:text-white"
            }`}
          >
            <SidebarSimple size={15} weight="bold" />
            Tape
          </button>
        </div>
      </div>

      {tab === "trades" && (
        <Trades
          mint={mint}
          page={tradesPage}
          market={market}
          kind={kind}
          who={who}
          onWho={onWho}
        />
      )}

      {tab === "position" && (
        <PositionsTab
          mint={mint}
          market={market}
          symbol={symbol}
          connected={connected}
          walletAddress={walletAddress}
          position={position}
          myTrades={myTrades}
          onConnect={openWalletDialog}
          onQuickSell={onQuickSell}
        />
      )}

      {tab === "holders" && (
        <Holders mint={mint} market={market} safety={safety} onPick={showWallet} />
      )}

      {tab === "traders" && (
        <Traders mint={mint} market={market} safety={safety} onPick={showWallet} />
      )}

      {tab === "early" && (
        <EarlyBuyers market={market} safety={safety} onPick={showWallet} />
      )}

      {tab === "clusters" && (
        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto [scrollbar-width:thin] lg:overflow-hidden">
          <ClusterMap
            report={safety ? (safety.forensics ?? EMPTY_FORENSICS) : null}
            onPick={showWallet}
          />
        </div>
      )}

      {tab === "dev" && <DevTokensTab mint={mint} maker={market?.maker ?? null} />}

      {tab === "pools" && <Pools all={pools} market={market} />}

      {tab === "blocks" && (
        <div className="min-h-0 flex-1 basis-0 overflow-y-auto [scrollbar-width:thin]">
          <Tape mint={mint} />
        </div>
      )}
    </section>
  );
}

/** What stands at an address that is no coin. */
export function NoCoin({ mint }: { mint?: string }) {
  return (
    <main className="wrap pt-6 sm:pt-7">
      <section className="card grid justify-items-center px-6 py-16 text-center sm:py-24">
        <Pixels art={DROP} className="h-[102px]" />
        <h1 className="mt-7 font-display text-[clamp(1.9rem,4vw,2.75rem)] leading-[1.1]">
          Nobody knows this coin
        </h1>
        <p className="mt-3 max-w-[48ch] text-pretty text-[17px] leading-relaxed text-white/70">
          There is no coin at this address. Look for its name in the screener, or check the
          address.
        </p>
        {mint && <p className="mt-3 break-all font-mono text-[15px] text-white/50">{mint}</p>}
        <ButtonLink href="/screener" icon={ArrowLeft} className="mt-7">
          Back to the screener
        </ButtonLink>
      </section>
    </main>
  );
}

/** How long the market feed has before our own server is asked for the coin. */
const PATIENCE = 900;

/** The coin as the trade box needs it: from the market feed, or from our server, which can read it from the chain.
 *  Undefined while it is looked up, null when there is none at this address. */
function useToken(mint: string, market: Market | null): Token | null | undefined {
  const [token, setToken] = useState<Token | null>();
  const known = market?.newer !== undefined;
  useEffect(() => {
    if (known) return;
    let timer: ReturnType<typeof setTimeout>;
    let gone = false;
    const look = async () => {
      const answer = await fetch(`/api/tokens/${mint}`, {
        signal: AbortSignal.timeout(12_000),
      }).catch(() => null);
      const found = answer?.ok
        ? ((await answer.json().catch(() => null)) as { token: Token } | null)
        : null;
      if (gone) return;
      if (found) return setToken(found.token);
      // A coin that is seconds old may not be there yet. Our node has heard of it by then.
      const fresh = answer?.status !== 404 || (await heard(mint));
      if (gone) return;
      if (!fresh) setToken(null);
      timer = setTimeout(look, fresh ? 1_500 : 8_000);
    };
    timer = setTimeout(look, PATIENCE);
    return () => {
      gone = true;
      clearTimeout(timer);
    };
  }, [mint, known]);
  if (market?.newer === undefined) return token;
  return {
    mint,
    symbol: market.symbol,
    name: market.name,
    image: market.icon,
    decimals: market.decimals,
    newer: market.newer,
    price: market.price,
  };
}

/** Whether the coin is among the last ones that our node read out of the blocks. */
async function heard(mint: string): Promise<boolean> {
  const page = await fetch("/api/coins")
    .then((answer) => (answer.ok ? (answer.json() as Promise<LaunchPage>) : null))
    .catch(() => null);
  return page !== null && [...page.newest, ...page.busiest].some((coin) => coin[3] === mint);
}

/** The title of the browser's tab, which gets its own back in the end. */
function useTitle(text: string | null) {
  useEffect(() => {
    if (!text) return;
    const before = document.title;
    document.title = text;
    return () => {
      if (document.title === text) document.title = before;
    };
  }, [text]);
}
