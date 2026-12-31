"use client";

import {
  ArrowCounterClockwise,
  ArrowLeft,
  ArrowsInSimple,
  ArrowsOutSimple,
  ArrowUpRight,
  SidebarSimple,
  Table,
} from "@phosphor-icons/react";
import { type CSSProperties, type RefObject, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { DROP } from "@/lib/art";
import { bring, type FirstLook } from "@/lib/brought";
import { usePicture } from "@/lib/forensics/use";
import { plain } from "@/lib/format";
import { useCounted } from "@/lib/holders";
import { amountOf, useHoldings } from "@/lib/holdings";
import { inSight } from "@/lib/in-sight";
import type { LaunchPage } from "@/lib/launch";
import { type Market, useMarket, useSol } from "@/lib/market";
import { dollars, price } from "@/lib/money";
import { useChecked, useMaker, usePoolsOf } from "@/lib/more";
import type { Maker, Pools as AllPools } from "@/lib/more-read";
import { pictureOf } from "@/lib/picture";
import {
  computeHoldersBenchmarks,
  computeWalletPosition,
  type WalletPosition,
} from "@/lib/position";
import { useRounds } from "@/lib/rounds";
import { roundsTab } from "@/lib/rounds-read";
import {
  ALL_TERMINAL_TABS,
  defaultBottomTab,
  resolveAfterTapeToggle,
  resolveWalletPickTarget,
  type TerminalTab,
  visibleBottomTabs,
  withRounds,
} from "@/lib/terminal-layout";
import {
  clampPaneSizes,
  clearPaneSizes,
  defaultPaneSizes,
  EXPANDED_CHART_RATIO,
  isDefaultPaneSizes,
  loadPaneSizes,
  MAX_RAIL_WIDTH,
  MAX_TAPE_WIDTH,
  MIN_RAIL_WIDTH,
  MIN_TAPE_WIDTH,
  type PaneSizes,
  resizeChartDivider,
  resizeRailDivider,
  resizeTapeDivider,
  savePaneSizes,
  type WorkspaceBounds,
} from "@/lib/terminal-panes";
import { type Token, toNumber } from "@/lib/token";
import { useTraders } from "@/lib/traders";
import { type Trade, type Trades as TradesPage, useTrades, useTradesOf } from "@/lib/trades";
import { hasChart } from "@/lib/unread/merge";
import { openWalletDialog, wallet } from "@/lib/wallet";
import { ButtonLink } from "../Button";
import { Pixels } from "../Pixels";
import { Way } from "../Way";
import { Chart } from "./Chart";
import { DevTokensTab } from "./DevTokensTab";
import { EarlyBuyers } from "./EarlyBuyers";
import { Figures } from "./Figures";
import { Forensics } from "./forensics/Forensics";
import { Head } from "./Head";
import { Holders } from "./Holders";
import { LiveTape } from "./LiveTape";
import { many } from "./parts";
import { Net } from "./Net";
import { NoChart } from "./NoChart";
import { placeOf } from "./pool";
import { Pools } from "./Pools";
import { PositionsTab } from "./PositionsTab";
import { Rounds } from "./Rounds";
import { SplitHandle } from "./SplitHandle";
import { Tape } from "./Tape";
import { TokenIntelRail } from "./TokenIntelRail";
import { type QuickOrder, TradeBox } from "./TradeBox";
import { Traders } from "./Traders";
import { EVERY, type Kind, Kinds, Trades } from "./Trades";
import { WalletInspectorProvider } from "./WalletHoverCard";

const DESKTOP_MEDIA_QUERY = "(min-width: 1280px)";
/** So high the tables have to be for the map of the wallets. */
const MAP_ROOM = 380;

type Seek = { wallet: string; on: "holders" | "clusters" } | null;

function scrollToRef(ref: RefObject<HTMLElement | null>) {
  const reduced =
    typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
  ref.current?.scrollIntoView({ behavior: reduced ? "auto" : "smooth", block: "start" });
}

function scrollIfStacked(ref: RefObject<HTMLElement | null>) {
  if (typeof matchMedia === "function" && matchMedia("(max-width: 1279px)").matches) {
    scrollToRef(ref);
  }
}

/** Blood single-viewport 3-column coin trading terminal: header strip, candles + workbench, full-height live tape, and execution/intel rail. */
export function CoinPage({ mint, first }: { mint: string; first: FirstLook }) {
  // Before anybody on the page asks for something.
  useState(() => bring(mint, first));
  const read = useMarket([mint]).get(mint) ?? null;
  const token = useToken(mint, read);
  const market = useCounted(mint, read);
  const pools = usePoolsOf(mint);
  const sol = useSol();
  const place = useMemo(() => placeOf(pools), [pools]);
  // The candles and the trades are those of the pools that the engine reads, and the deepest one may be another.
  const traded = pools?.pools.find(({ volume }) => volume !== null);
  const safety = useChecked(mint);
  const tradesPage = useTrades(hasChart(market) ? mint : "");
  const traders = useTraders(mint);
  const makerHistory = useMaker(market?.maker ?? null);

  // The market knows it best, even when it says that nobody does. The last trade is no price of now.
  const priceNow = market ? market.price : (token?.price ?? null);

  const { address: walletAddress } = wallet.use();
  const connected = Boolean(walletAddress);
  const holdings = useHoldings();
  const myTrades = useTradesOf(mint, walletAddress);

  const [viewportReady, setViewportReady] = useState(false);
  const [isDesktop, setIsDesktop] = useState(true);
  const [tab, setTab] = useState<TerminalTab>("holders");
  const [kind, setKind] = useState<Kind>(EVERY);
  const [who, setWho] = useState<string | null>(null);
  /** The wallet that the map has sent somebody to the holders for, or the other way round. */
  const [seek, setSeek] = useState<Seek>(null);
  const [quickOrder, setQuickOrder] = useState<QuickOrder | null>(null);
  const [showTape, setShowTape] = useState(true);
  const [workbenchExpand, setWorkbenchExpand] = useState<false | "manual" | "clusters">(false);
  const [tradeInView, setTradeInView] = useState(false);
  const [viewportWidth, setViewportWidth] = useState(1440);
  const [workspaceSize, setWorkspaceSize] = useState({ width: 1440, height: 780 });
  const [panes, setPanes] = useState<PaneSizes>(() => defaultPaneSizes(1440));

  const workspaceRef = useRef<HTMLDivElement>(null);
  const tablesRef = useRef<HTMLElement>(null);
  const tradeRef = useRef<HTMLDivElement>(null);
  const userPickedTabRef = useRef(false);
  const prevMintRef = useRef(mint);
  const dragOriginRef = useRef<PaneSizes>(panes);
  const latestPanesRef = useRef<PaneSizes>(panes);

  // Hydrate persisted desktop split-pane sizes after mount so SSR and initial hydration never diverge.
  useEffect(() => {
    if (typeof window === "undefined") return;
    const width = window.innerWidth;
    setViewportWidth(width);
    const saved = loadPaneSizes(width);
    setPanes(saved ?? defaultPaneSizes(width));
  }, []);

  // Measure live desktop workspace width & height so drag bounds clamp cleanly on window resizes.
  useEffect(() => {
    const node = workspaceRef.current;
    if (!node || typeof ResizeObserver === "undefined") return;
    const sync = () => {
      const rect = node.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        setWorkspaceSize({ width: rect.width, height: rect.height });
      }
      if (typeof window !== "undefined") {
        setViewportWidth(window.innerWidth);
      }
    };
    sync();
    const observer = new ResizeObserver(sync);
    observer.observe(node);
    return () => observer.disconnect();
  }, [Boolean(token || market)]);

  // Track the xl (>= 1280px) desktop breakpoint SSR-safely so LiveTape and bottom Trades stay mutually exclusive.
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      setViewportReady(true);
      return;
    }
    const media = window.matchMedia(DESKTOP_MEDIA_QUERY);
    const syncViewport = (desktop: boolean) => {
      setIsDesktop(desktop);
      setViewportReady(true);
      if (!desktop && !userPickedTabRef.current) {
        setTab("trades");
      }
    };
    syncViewport(media.matches);
    const onChange = (event: MediaQueryListEvent) => syncViewport(event.matches);
    if (typeof media.addEventListener === "function") {
      media.addEventListener("change", onChange);
      return () => media.removeEventListener("change", onChange);
    }
    media.addListener(onChange);
    return () => media.removeListener(onChange);
  }, []);

  // Auto-hide the sticky mobile Buy/Sell bar while the inline TradeBox is on screen.
  useEffect(() => {
    const node = tradeRef.current;
    if (!node || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      (entries) => setTradeInView(inSight(entries)),
      { threshold: 0.15 },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [Boolean(token)]);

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
        priceUsd: priceNow,
        solUsd: sol,
        supply: market?.supply ?? null,
      }),
    [connected, myTrades, holdingTokens, priceNow, sol, market?.supply],
  );

  const hasPosition = connected && position.hasPosition;
  const layoutStateRef = useRef({ isDesktop, showTape, hasPosition });
  layoutStateRef.current = { isDesktop, showTape, hasPosition };

  // Reset per-coin transient terminal state when switching mints.
  useEffect(() => {
    setQuickOrder(null);
    setWho(null);
    setKind(EVERY);
    setWorkbenchExpand(false);
    if (prevMintRef.current !== mint) {
      prevMintRef.current = mint;
      userPickedTabRef.current = false;
      setTab(defaultBottomTab(layoutStateRef.current));
    }
  }, [mint]);

  // Guarantee desktop never renders bottom Trades alongside the vertical LiveTape rail.
  useEffect(() => {
    if (isDesktop && showTape && tab === "trades") {
      setTab(defaultBottomTab({ isDesktop: true, showTape: true, hasPosition }));
    }
  }, [isDesktop, showTape, tab, hasPosition]);

  const effectiveTab: TerminalTab =
    isDesktop && showTape && tab === "trades"
      ? defaultBottomTab({ isDesktop: true, showTape: true, hasPosition })
      : tab;

  const benchmarks = useMemo(() => computeHoldersBenchmarks(traders), [traders]);

  const symbol = plain(market?.symbol ?? token?.symbol ?? "", 20);
  const liveCap = market?.cap != null && Number.isFinite(market.cap) && market.cap > 0 ? market.cap : null;
  const livePrice = market?.price != null && Number.isFinite(market.price) && market.price > 0 ? market.price : null;
  const tabMetric = liveCap ?? livePrice;
  const [tickArrow, setTickArrow] = useState<"↑" | "↓" | null>(null);
  const lastTabMetric = useRef<number | null>(null);

  useEffect(() => {
    lastTabMetric.current = null;
    setTickArrow(null);
  }, [mint]);

  useEffect(() => {
    if (tabMetric === null) return;
    const prev = lastTabMetric.current;
    lastTabMetric.current = tabMetric;
    if (prev !== null && tabMetric !== prev) {
      setTickArrow(tabMetric > prev ? "↑" : "↓");
    }
  }, [tabMetric]);

  const fallbackArrow =
    market?.stats["5m"].change != null && Math.abs(market.stats["5m"].change) >= 0.005
      ? market.stats["5m"].change > 0
        ? "↑"
        : "↓"
      : null;
  const tabArrow = tickArrow ?? fallbackArrow;
  const tabValue = liveCap !== null ? dollars(liveCap) : livePrice !== null ? price(livePrice) : null;
  useTitle(
    symbol
      ? tabValue
        ? `${symbol}${tabArrow ? ` ${tabArrow}` : ""} ${tabValue} | Blood`
        : `${symbol} | Blood`
      : null,
  );

  // The map needs more room than a table. Where the tables are low it has some of the chart's for as long as somebody looks at it.
  const isLow = isDesktop && workspaceSize.height * (1 - panes.chartRatio) < MAP_ROOM;
  const selectTab = useCallback(
    (next: TerminalTab) => {
      userPickedTabRef.current = true;
      setSeek(null);
      const resolved =
        isDesktop && showTape && next === "trades"
          ? defaultBottomTab({ isDesktop: true, showTape: true, hasPosition })
          : next;
      setTab(resolved);
      setWorkbenchExpand((prev) => (resolved !== "clusters" ? (prev === "clusters" ? false : prev) : prev || (isLow ? "clusters" : false)));
    },
    [isDesktop, showTape, hasPosition, isLow],
  );

  const openTab = useCallback(
    (next: TerminalTab) => {
      selectTab(next);
      scrollIfStacked(tablesRef);
    },
    [selectTab],
  );

  const openClusters = useCallback(() => {
    userPickedTabRef.current = true;
    setTab("clusters");
    setWorkbenchExpand((prev) => prev || "clusters");
    scrollIfStacked(tablesRef);
  }, []);

  const openMap = useCallback(
    (wallet: string) => {
      openClusters();
      setSeek({ wallet, on: "clusters" });
    },
    [openClusters],
  );

  const openRow = useCallback(
    (wallet: string) => {
      openTab("holders");
      setSeek({ wallet, on: "holders" });
    },
    [openTab],
  );

  const toggleTape = useCallback(() => {
    const nextShowTape = !showTape;
    const nextTab = resolveAfterTapeToggle({
      nextShowTape,
      currentTab: effectiveTab,
      hasPosition,
    });
    setShowTape(nextShowTape);
    setTab(nextTab);
    userPickedTabRef.current = true;
    if (nextTab !== "clusters") {
      setWorkbenchExpand((prev) => (prev === "clusters" ? false : prev));
    }
  }, [showTape, effectiveTab, hasPosition]);

  const pickWallet = useCallback(
    (walletAddr: string) => {
      setWho(walletAddr);
      setKind(EVERY);
      const target = resolveWalletPickTarget({
        isDesktop,
        showTape,
        currentTab: effectiveTab,
      });
      if (target.nextTab !== effectiveTab) {
        selectTab(target.nextTab);
      }
      if (target.scrollStacked) {
        scrollToRef(tablesRef);
      }
    },
    [isDesktop, showTape, effectiveTab, selectTab],
  );

  const handleQuickSell = useCallback((pct: number) => {
    setQuickOrder((prev) => ({
      side: "sell",
      pct,
      nonce: (prev?.nonce ?? 0) + 1,
    }));
    scrollIfStacked(tradeRef);
  }, []);

  const expanded = workbenchExpand !== false;

  const workspaceBounds: WorkspaceBounds = useMemo(
    () => ({
      width: workspaceSize.width,
      height: workspaceSize.height,
      showTape,
    }),
    [workspaceSize.width, workspaceSize.height, showTape],
  );
  const workspaceBoundsRef = useRef(workspaceBounds);
  workspaceBoundsRef.current = workspaceBounds;

  const effectivePanes = useMemo(
    () =>
      clampPaneSizes(
        expanded ? { ...panes, chartRatio: EXPANDED_CHART_RATIO } : panes,
        workspaceBounds,
      ),
    [panes, expanded, workspaceBounds],
  );
  latestPanesRef.current = effectivePanes;

  const hasCustomLayout = !isDefaultPaneSizes(panes, viewportWidth);

  const beginPaneDrag = useCallback(() => {
    dragOriginRef.current = latestPanesRef.current;
  }, []);

  const beginChartDrag = useCallback(() => {
    dragOriginRef.current = latestPanesRef.current;
    setWorkbenchExpand(false);
  }, []);

  const commitPanes = useCallback(() => {
    savePaneSizes(latestPanesRef.current);
  }, []);

  const handleTapeDrag = useCallback((deltaX: number) => {
    const next = resizeTapeDivider(dragOriginRef.current, deltaX, workspaceBoundsRef.current);
    latestPanesRef.current = next;
    setPanes(next);
  }, []);

  const handleTapeStep = useCallback((deltaX: number) => {
    const next = resizeTapeDivider(latestPanesRef.current, deltaX, workspaceBoundsRef.current);
    latestPanesRef.current = next;
    setPanes(next);
    savePaneSizes(next);
  }, []);

  const handleTapeReset = useCallback(() => {
    const base = defaultPaneSizes(viewportWidth);
    const next = clampPaneSizes({ ...latestPanesRef.current, tapeWidth: base.tapeWidth }, workspaceBoundsRef.current);
    latestPanesRef.current = next;
    setPanes(next);
    savePaneSizes(next);
  }, [viewportWidth]);

  const handleRailDrag = useCallback((deltaX: number) => {
    const next = resizeRailDivider(dragOriginRef.current, deltaX, workspaceBoundsRef.current);
    latestPanesRef.current = next;
    setPanes(next);
  }, []);

  const handleRailStep = useCallback((deltaX: number) => {
    const next = resizeRailDivider(latestPanesRef.current, deltaX, workspaceBoundsRef.current);
    latestPanesRef.current = next;
    setPanes(next);
    savePaneSizes(next);
  }, []);

  const handleRailReset = useCallback(() => {
    const base = defaultPaneSizes(viewportWidth);
    const next = clampPaneSizes({ ...latestPanesRef.current, railWidth: base.railWidth }, workspaceBoundsRef.current);
    latestPanesRef.current = next;
    setPanes(next);
    savePaneSizes(next);
  }, [viewportWidth]);

  const handleChartDrag = useCallback((deltaY: number) => {
    const next = resizeChartDivider(dragOriginRef.current, deltaY, workspaceBoundsRef.current);
    latestPanesRef.current = next;
    setPanes(next);
  }, []);

  const handleChartStep = useCallback((deltaY: number) => {
    setWorkbenchExpand(false);
    const next = resizeChartDivider(latestPanesRef.current, deltaY, workspaceBoundsRef.current);
    latestPanesRef.current = next;
    setPanes(next);
    savePaneSizes(next);
  }, []);

  const handleChartReset = useCallback(() => {
    setWorkbenchExpand(false);
    const base = defaultPaneSizes(viewportWidth);
    const next = clampPaneSizes({ ...latestPanesRef.current, chartRatio: base.chartRatio }, workspaceBoundsRef.current);
    latestPanesRef.current = next;
    setPanes(next);
    savePaneSizes(next);
  }, [viewportWidth]);

  const handleResetAllPanes = useCallback(() => {
    const base = defaultPaneSizes(viewportWidth);
    setWorkbenchExpand(false);
    latestPanesRef.current = base;
    setPanes(base);
    clearPaneSizes();
  }, [viewportWidth]);

  if (token === null && !market) return <NoCoin mint={mint} />;

  const desktopCols = showTape
    ? "xl:grid-cols-[minmax(0,1fr)_var(--pane-tape)_var(--pane-rail)]"
    : "xl:grid-cols-[minmax(0,1fr)_var(--pane-rail)]";

  const workspaceVars = {
    "--pane-tape": `${effectivePanes.tapeWidth}px`,
    "--pane-rail": `${effectivePanes.railWidth}px`,
    "--pane-chart": `${(effectivePanes.chartRatio * 100).toFixed(2)}%`,
  } as CSSProperties;

  const handleMobileAction = (side: "buy" | "sell") => {
    setQuickOrder((prev) => ({
      side,
      nonce: (prev?.nonce ?? 0) + 1,
    }));
    scrollToRef(tradeRef);
  };

  return (
    <main className="mx-auto w-full max-xl:max-w-[1600px] max-xl:px-[clamp(14px,4.5vw,56px)] max-xl:pb-20 max-xl:pt-3 xl:flex xl:h-[calc(100dvh-61px)] xl:max-w-[1920px] xl:flex-col xl:overflow-hidden xl:border-x xl:border-white/[0.08] xl:bg-ink">
      <WalletInspectorProvider
        mint={mint}
        market={market}
        sol={sol}
        safety={safety}
        trades={tradesPage.trades}
        myWallet={walletAddress}
        onPickWallet={pickWallet}
        onOpenClusters={openMap}
      >
        {/* Row 1: Full-width flush coin header strip */}
        <div className="max-xl:mb-3 xl:shrink-0">
          <Head
            mint={mint}
            market={market}
            token={token ?? null}
            place={place}
            pools={pools}
            safety={safety}
            onOpenClusters={openClusters}
          />
        </div>

        {/* Row 2: 3-column resizable hairline workspace on desktop (>= 1280px), natural stacked order on mobile/tablet */}
        <div
          ref={workspaceRef}
          style={workspaceVars}
          className={`max-xl:grid max-xl:grid-cols-[minmax(0,1fr)] max-xl:gap-3 max-xl:[grid-template-areas:'chart''trade''figures''intel''tables'] xl:grid xl:min-h-0 xl:flex-1 ${desktopCols}`}
        >
          {/* Column 1: Candles chart + resizable horizontal split + bottom multi-tab workbench */}
          <div className="max-xl:contents xl:flex xl:min-h-0 xl:min-w-0 xl:flex-col">
            <div className="min-w-0 overflow-hidden max-xl:card max-xl:h-[345px] max-xl:sm:h-[440px] max-xl:[grid-area:chart] xl:h-[var(--pane-chart)] xl:min-h-[210px] xl:shrink-0 xl:rounded-none xl:border-0">
              <Net of={mint}>
                <Chart
                  mint={mint}
                  market={market}
                  venue={traded?.dex || market?.launchpad || null}
                  sol={sol}
                  safety={safety}
                  myAvgBuy={position.avgBuyPrice}
                  topHoldersAvgBuy={benchmarks.avgBuyPrice}
                  topHoldersAvgSell={benchmarks.avgSellPrice}
                  instead={<NoChart symbol={symbol} pools={pools} onPools={() => openTab("pools")} />}
                />
              </Net>
            </div>

            <div className="max-xl:contents xl:relative xl:flex xl:min-h-[155px] xl:flex-1 xl:flex-col">
              <SplitHandle
                orientation="horizontal"
                label="Resize chart and workbench height"
                valueNow={Math.round(effectivePanes.chartRatio * 100)}
                valueMin={24}
                valueMax={80}
                onDragStart={beginChartDrag}
                onDrag={handleChartDrag}
                onDragEnd={commitPanes}
                onStep={handleChartStep}
                onReset={handleChartReset}
                className="hidden xl:flex"
              />
              <Tables
                mint={mint}
                symbol={symbol}
                pair={traded?.against || "SOL"}
                market={market}
                pools={pools}
                tradesPage={tradesPage}
                makerHistory={makerHistory}
                connected={connected}
                walletAddress={walletAddress}
                position={position}
                myTrades={myTrades}
                isDesktop={isDesktop}
                viewportReady={viewportReady}
                tab={effectiveTab}
                onTab={selectTab}
                kind={kind}
                onKind={setKind}
                who={who}
                onWho={setWho}
                onPickWallet={pickWallet}
                seek={seek}
                onMap={openMap}
                onRow={openRow}
                showTape={showTape}
                onToggleTape={toggleTape}
                expanded={expanded}
                onToggleExpand={() => setWorkbenchExpand((prev) => (prev ? false : "manual"))}
                hasCustomLayout={hasCustomLayout}
                onResetLayout={handleResetAllPanes}
                onQuickSell={handleQuickSell}
                sectionRef={tablesRef}
              />
            </div>
          </div>

          {/* Column 2: Full-height resizable streaming trade tape on desktop (>= 1280px) */}
          {showTape && (!viewportReady || isDesktop) && (
            <div className="hidden xl:relative xl:flex xl:min-h-0 xl:min-w-0 xl:flex-col xl:border-l xl:border-white/10">
              <SplitHandle
                orientation="vertical"
                label="Resize live trade tape width"
                valueNow={effectivePanes.tapeWidth}
                valueMin={MIN_TAPE_WIDTH}
                valueMax={MAX_TAPE_WIDTH}
                onDragStart={beginPaneDrag}
                onDrag={handleTapeDrag}
                onDragEnd={commitPanes}
                onStep={handleTapeStep}
                onReset={handleTapeReset}
                className="hidden xl:flex"
              />
              <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
                <Net of={mint}>
                  <LiveTape
                    mint={mint}
                    page={tradesPage}
                    market={market}
                    sol={sol}
                    safety={safety}
                    myWallet={walletAddress}
                    who={who}
                    onWho={setWho}
                    kind={kind}
                    onKind={setKind}
                    onPickWallet={pickWallet}
                  />
                </Net>
              </div>
            </div>
          )}

          {/* Column 3: Resizable right execution & token intelligence rail */}
          <div className="max-xl:contents xl:relative xl:flex xl:min-h-0 xl:min-w-0 xl:flex-col xl:border-l xl:border-white/10 xl:bg-panel">
            <SplitHandle
              orientation="vertical"
              label="Resize right trade and intel panel width"
              valueNow={effectivePanes.railWidth}
              valueMin={MIN_RAIL_WIDTH}
              valueMax={MAX_RAIL_WIDTH}
              onDragStart={beginPaneDrag}
              onDrag={handleRailDrag}
              onDragEnd={commitPanes}
              onStep={handleRailStep}
              onReset={handleRailReset}
              className="hidden xl:flex"
            />
            <div className="max-xl:contents xl:flex xl:min-h-0 xl:flex-1 xl:flex-col xl:divide-y xl:divide-white/10 xl:overflow-y-auto [scrollbar-width:thin]">
              <div className="min-w-0 max-xl:[grid-area:figures] xl:shrink-0">
                <Figures market={market} pools={pools} sol={sol} />
              </div>

              <div ref={tradeRef} className="min-w-0 scroll-mt-4 max-xl:[grid-area:trade] xl:shrink-0">
                {token ? (
                  <Net of={mint}>
                    <TradeBox
                      token={token}
                      market={market}
                      sol={sol}
                      position={position}
                      quickOrder={quickOrder}
                      onOpenPosition={() => openTab("position")}
                    />
                  </Net>
                ) : (
                  <div className="h-[265px] bg-panel max-xl:card" />
                )}
              </div>

              {/* Never longer than the room that is left: the rail does not scroll. */}
              <div className="min-w-0 max-xl:[grid-area:intel] xl:flex xl:min-h-[130px] xl:flex-1 xl:basis-0 xl:flex-col">
                <Net of={mint}>
                  <TokenIntelRail
                    mint={mint}
                    market={market}
                    place={place}
                    safety={safety}
                    symbol={symbol}
                    onMap={(wallet) => (wallet ? openMap(wallet) : openClusters())}
                  />
                </Net>
              </div>
            </div>
          </div>
        </div>
      </WalletInspectorProvider>

      {/* Sticky mobile quick-trade bar — balanced polarity, auto-hides when inline TradeBox is in view */}
      <div
        aria-hidden={tradeInView}
        className={`fixed inset-x-0 bottom-0 z-40 grid grid-cols-2 gap-2 border-t border-white/12 bg-[#0d0d0e]/95 px-3 py-2.5 backdrop-blur transition-all duration-200 xl:hidden ${
          tradeInView ? "pointer-events-none translate-y-full opacity-0" : "translate-y-0 opacity-100"
        }`}
      >
        <button
          type="button"
          tabIndex={tradeInView ? -1 : 0}
          onClick={() => handleMobileAction("buy")}
          className="flex h-11 items-center justify-center rounded-[10px] bg-up text-[15px] font-semibold text-[#05140a] transition-colors hover:bg-[#57d897]"
        >
          Buy {symbol || "coin"}
        </button>
        <button
          type="button"
          tabIndex={tradeInView ? -1 : 0}
          onClick={() => handleMobileAction("sell")}
          className="flex h-11 items-center justify-center rounded-[10px] bg-blood text-[15px] font-semibold text-white transition-colors hover:bg-[#b51a24]"
        >
          Sell {symbol || "coin"}
        </button>
      </div>
    </main>
  );
}

function Tables({
  mint,
  symbol,
  pair,
  market,
  pools,
  tradesPage,
  makerHistory,
  connected,
  walletAddress,
  position,
  myTrades,
  isDesktop,
  viewportReady,
  tab,
  onTab,
  kind,
  onKind,
  who,
  onWho,
  onPickWallet,
  seek,
  onMap,
  onRow,
  showTape,
  onToggleTape,
  expanded,
  onToggleExpand,
  hasCustomLayout,
  onResetLayout,
  onQuickSell,
  sectionRef,
}: {
  mint: string;
  symbol: string;
  pair: string;
  market: Market | null;
  pools: AllPools | null;
  tradesPage: TradesPage;
  makerHistory: Maker | null;
  connected: boolean;
  walletAddress: string | null;
  position: WalletPosition;
  myTrades: Trade[] | null;
  isDesktop: boolean;
  viewportReady: boolean;
  tab: TerminalTab;
  onTab: (tab: TerminalTab) => void;
  kind: Kind;
  onKind: (kind: Kind) => void;
  who: string | null;
  onWho: (wallet: string | null) => void;
  onPickWallet: (wallet: string) => void;
  seek: Seek;
  onMap: (wallet: string) => void;
  onRow: (wallet: string) => void;
  showTape: boolean;
  onToggleTape: () => void;
  expanded: boolean;
  onToggleExpand: () => void;
  hasCustomLayout: boolean;
  onResetLayout: () => void;
  onQuickSell: (pct: number) => void;
  sectionRef: RefObject<HTMLElement | null>;
}) {
  const { picture } = usePicture(mint, 60_000);

  const maskedTradeCount = useMemo(() => {
    const trades = tradesPage.trades;
    if (!trades?.length) return 0;
    let count = 0;
    for (const trade of trades) {
      if (trade.masked) count += 1;
    }
    return count;
  }, [tradesPage.trades]);

  const rounds = useRounds(mint, market?.launchpad);
  const { name: roundsName, count: roundsCount } = roundsTab(rounds);

  const counts: Partial<Record<TerminalTab, number | null>> = {
    holders: market?.holders ?? null,
    rounds: roundsCount,
    clusters: picture?.groups.length || null,
    dev: makerHistory && makerHistory.made > 0 ? makerHistory.made : null,
    pools: pools && pools.pools.length > 0 ? pools.pools.length : null,
  };

  const tabs = withRounds(viewportReady ? visibleBottomTabs({ isDesktop, showTape }) : ALL_TERMINAL_TABS, roundsName);

  return (
    <section
      ref={sectionRef}
      aria-label="Trades, positions, holders, and forensics"
      className={`flex min-h-0 min-w-0 scroll-mt-4 flex-col overflow-hidden max-xl:card max-xl:[grid-area:tables] xl:flex-1 xl:rounded-none xl:border-0 xl:border-t xl:border-white/10 xl:bg-panel ${tab === "clusters" ? "md:max-xl:h-[600px]" : "max-xl:h-[520px]"}`}
    >
      <div className="flex shrink-0 flex-col gap-y-1.5 border-b border-white/10 px-2 py-1.5 xl:h-[38px] xl:flex-row xl:flex-nowrap xl:items-center xl:justify-between xl:gap-x-1.5 xl:py-0">
        <div className="relative min-w-0 flex-1 xl:h-full">
          <div className="flex h-full min-w-0 items-center gap-0.5 overflow-x-auto pr-8 [scrollbar-width:none] xl:pr-1">
            {tabs.map(([id, name]) => {
            const active = id === tab;
            const hasHoldingDot = id === "position" && connected && position.hasPosition;
            return (
              <button
                key={id}
                type="button"
                onClick={(event) => (onTab(id), event.currentTarget.scrollIntoView({ block: "nearest", inline: "center" }))}
                aria-pressed={active}
                className={`relative inline-flex h-[28px] shrink-0 items-center whitespace-nowrap rounded-[6px] px-1.5 text-[12px] font-semibold transition-colors 2xl:px-2 xl:h-full xl:rounded-none ${
                  id === "trades" && showTape ? "xl:hidden" : ""
                } ${
                  active
                    ? "bg-white/[0.08] text-white xl:bg-white/[0.05]"
                    : "text-white/60 hover:bg-white/[0.05] hover:text-white"
                }`}
              >
                {name}
                {hasHoldingDot && (
                  <span
                    aria-hidden
                    className={`ml-1 size-1.5 shrink-0 rounded-full ${
                      position.holdingTokens > 0
                        ? "bg-up"
                        : active
                          ? "bg-white/75"
                          : "bg-white/45"
                    }`}
                  />
                )}
                {counts[id] != null && (
                  <span className="ml-1 text-[12px] font-medium tabular-nums text-white/55 max-sm:hidden">
                    {many(counts[id])}
                  </span>
                )}
                {active && (
                  <span aria-hidden className="absolute inset-x-0 bottom-0 h-[2px] bg-blood" />
                )}
              </button>
            );
          })}
          </div>
          <span
            aria-hidden
            className="pointer-events-none absolute inset-y-0 right-0 w-9 bg-gradient-to-l from-panel via-panel/85 to-transparent xl:hidden"
          />
        </div>

        <div className={`shrink-0 items-center gap-1 ${tab === "trades" ? "flex" : "hidden xl:flex"}`}>
          {tab === "trades" && (
            <Kinds kind={kind} onKind={onKind} maskedCount={maskedTradeCount} />
          )}
          <Way
            href="/rpc"
            title="Open Blood RPC (Direct QUIC + WebSocket)"
            className="hidden h-[26px] shrink-0 items-center gap-0.5 whitespace-nowrap rounded-[6px] px-1.5 text-[12px] font-medium tabular-nums text-white/65 transition-colors hover:bg-white/[0.06] hover:text-white xl:inline-flex"
          >
            RPC
            <ArrowUpRight size={11} weight="bold" aria-hidden className="shrink-0 opacity-60" />
          </Way>
          {hasCustomLayout && (
            <button
              type="button"
              onClick={onResetLayout}
              aria-label="Reset panel sizes"
              title="Reset panel sizes"
              className="hidden h-[26px] w-[26px] items-center justify-center rounded-[6px] border border-white/15 bg-transparent text-white/60 transition-colors hover:border-white/30 hover:text-white xl:inline-flex"
            >
              <ArrowCounterClockwise size={13} weight="bold" />
            </button>
          )}
          <button
            type="button"
            onClick={onToggleExpand}
            aria-pressed={expanded}
            aria-label={expanded ? "Restore workbench height" : "Expand workbench height"}
            title={expanded ? "Restore workbench height" : "Expand workbench height"}
            className={`hidden h-[26px] w-[26px] items-center justify-center rounded-[6px] border transition-colors xl:inline-flex ${
              expanded
                ? "border-accent/55 bg-[#2b070c] text-white hover:border-accent"
                : "border-white/15 bg-transparent text-white/60 hover:border-white/30 hover:text-white"
            }`}
          >
            {expanded ? <ArrowsInSimple size={13} weight="bold" /> : <ArrowsOutSimple size={13} weight="bold" />}
          </button>
          <button
            type="button"
            onClick={onToggleTape}
            aria-label={
              showTape
                ? "Move trades to bottom table for a wider chart"
                : "Dock trades as a vertical live tape beside the chart"
            }
            title={
              showTape
                ? "Move trades to bottom table for a wider chart"
                : "Dock trades as a vertical live tape beside the chart"
            }
            className={`hidden h-[26px] shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-[6px] border px-2 text-[12px] font-semibold transition-colors xl:inline-flex ${
              showTape
                ? "border-white/15 bg-white/[0.03] text-white/75 hover:border-white/30 hover:bg-white/[0.07] hover:text-white"
                : "border-accent/55 bg-[#2b070c] text-white hover:border-accent"
            }`}
          >
            {showTape ? (
              <>
                <Table size={13} weight="bold" />
                <span>Trades table</span>
              </>
            ) : (
              <>
                <SidebarSimple size={13} weight="bold" />
                <span>Live tape</span>
              </>
            )}
          </button>
        </div>
      </div>

      <Net of={`${mint} ${tab}`}>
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
          <Holders mint={mint} market={market} onPick={onPickWallet} onMap={onMap} seek={seek?.on === "holders" ? seek : null} />
        )}

        {tab === "rounds" && rounds && <Rounds mint={mint} all={rounds} />}

        {tab === "traders" && (
          <Traders mint={mint} market={market} onPick={onPickWallet} />
        )}

        {tab === "early" && (
          <EarlyBuyers market={market} onPick={onPickWallet} />
        )}

        {tab === "clusters" && (
          <Forensics mint={mint} pair={pair} focus={seek?.on === "clusters" ? seek.wallet : null} onRow={onRow} />
        )}

        {tab === "dev" && <DevTokensTab mint={mint} maker={market?.maker ?? null} />}

        {tab === "pools" && <Pools all={pools} market={market} />}

        {tab === "blocks" && (
          <div className="min-h-0 flex-1 basis-0 overflow-y-auto [scrollbar-width:thin]">
            <Tape mint={mint} />
          </div>
        )}
      </Net>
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
  if (market?.newer === undefined || market.decimals === null) return token;
  return {
    mint,
    symbol: market.symbol,
    name: market.name,
    image: pictureOf(mint),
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
