"use client";

import { ArrowLeft } from "@phosphor-icons/react";
import { type RefObject, useEffect, useRef, useState } from "react";
import { DROP } from "@/lib/art";
import { plain } from "@/lib/format";
import type { LaunchPage } from "@/lib/launch";
import { type Market, useMarket, useSol } from "@/lib/market";
import { price } from "@/lib/money";
import { type SafetyReport, useChecked, usePoolsOf } from "@/lib/more";
import type { Pools as AllPools } from "@/lib/more-read";
import type { Token } from "@/lib/token";
import { useTrades } from "@/lib/trades";
import { ButtonLink } from "../Button";
import { Pixels } from "../Pixels";
import { SwapCard } from "../trade/SwapCard";
import { Chart } from "./Chart";
import { ClusterMap, EMPTY_FORENSICS } from "./ClusterMap";
import { Figures } from "./Figures";
import { Head } from "./Head";
import { Holders } from "./Holders";
import { About, Before, Info } from "./Info";
import { many } from "./parts";
import { usePlace } from "./pool";
import { Pools } from "./Pools";
import { Safety } from "./Safety";
import { Tape } from "./Tape";
import { Traders } from "./Traders";
import { EVERY, Kinds, Trades } from "./Trades";

/** One coin: its chart and its trades, every figure at the side, and the swap. */
export function CoinPage({ mint }: { mint: string }) {
  const market = useMarket([mint]).get(mint) ?? null;
  const token = useToken(mint, market);
  const sol = useSol();
  const place = usePlace(mint);
  const pools = usePoolsOf(mint);
  const safety = useChecked(mint);
  const [tab, setTab] = useState<Tab>("trades");
  const tablesRef = useRef<HTMLElement>(null);
  const symbol = plain(market?.symbol ?? token?.symbol ?? "", 20);
  useTitle(symbol && market?.price != null ? `${symbol} ${price(market.price)}, Blood Client` : null);

  const openClusters = () => {
    setTab("clusters");
    const reduced = typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
    tablesRef.current?.scrollIntoView({ behavior: reduced ? "auto" : "smooth", block: "start" });
  };

  if (token === null && !market) return <NoCoin mint={mint} />;
  return (
    <main className="wrap !max-w-[1760px] pt-4 sm:pt-5">
      <div className="grid grid-cols-[minmax(0,1fr)] gap-4 [grid-template-areas:'head''chart''figures''swap''safety''tables''info'] xl:grid-cols-[minmax(0,1fr)_360px] xl:grid-rows-[auto_auto_1fr] xl:[grid-template-areas:'head_side''chart_side''tables_side']">
        <div className="min-w-0 [grid-area:head]"><Head mint={mint} market={market} token={token ?? null} place={place} /></div>
        <div className="card h-[420px] min-w-0 overflow-hidden [grid-area:chart] sm:h-[540px] xl:h-[clamp(540px,60vh,860px)]"><Chart mint={mint} market={market} sol={sol} /></div>
        {/* A phone has them one after the other, a wide screen in one column. */}
        <div className="contents xl:flex xl:flex-col xl:gap-4 xl:[grid-area:side]">
          <div className="min-w-0 max-xl:[grid-area:figures]"><Figures market={market} pools={pools} sol={sol} /></div>
          {/* The column is narrow: amounts are set smaller here than on the front page. */}
          <div className="min-w-0 max-xl:[grid-area:swap] [&_.figures]:!text-[26px] [&>div]:rounded-[20px] [&>div]:border [&>div]:border-white/10 [&>div]:shadow-none">
            {token ? <SwapCard receive={token} /> : <div className="h-[525px] bg-panel sm:h-[539px]" />}
          </div>
          <div className="min-w-0 max-xl:[grid-area:safety]"><Safety mint={mint} market={market} onOpenClusters={openClusters} /></div>
          <div className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-4 max-xl:[grid-area:info]">
            <Info mint={mint} market={market} place={place} />
            <About mint={mint} name={symbol} />
            <Before mint={mint} maker={market?.maker ?? null} />
          </div>
        </div>
        <Tables mint={mint} market={market} pools={pools} safety={safety} tab={tab} onTab={setTab} sectionRef={tablesRef} />
      </div>
      <p className="mt-4 text-[14px] text-white/50">What stands under “In the blocks” is read by our own node, without an RPC.</p>
    </main>
  );
}

const TABS = [
  ["trades", "Trades"],
  ["traders", "Top traders"],
  ["holders", "Holders"],
  ["clusters", "Clusters"],
  ["pools", "Pools"],
  ["blocks", "In the blocks"],
] as const;
type Tab = (typeof TABS)[number][0];

function Tables({
  mint,
  market,
  pools,
  safety,
  tab,
  onTab,
  sectionRef,
}: {
  mint: string;
  market: Market | null;
  pools: AllPools | null;
  safety: SafetyReport | null;
  tab: Tab;
  onTab: (tab: Tab) => void;
  sectionRef: RefObject<HTMLElement | null>;
}) {
  const [kind, setKind] = useState(EVERY);
  const [who, setWho] = useState<string | null>(null);
  const page = useTrades(mint);
  const counts: Partial<Record<Tab, number | null>> = {
    holders: market?.holders,
    clusters: safety?.forensics?.clusters.length || null,
    pools: pools?.pools.length,
  };
  /** All that one wallet did with the coin. */
  const show = (wallet: string) => {
    setWho(wallet);
    setKind(EVERY);
    onTab("trades");
  };
  return (
    <section
      ref={sectionRef}
      aria-label="Trades and holders"
      className="card flex h-[560px] min-w-0 scroll-mt-4 flex-col overflow-hidden [grid-area:tables] sm:h-[640px] xl:h-auto xl:min-h-[640px]"
    >
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-white/10 p-2.5">
        <div className="flex max-w-full gap-0.5 overflow-x-auto rounded-[11px] bg-white/[0.08] p-1 [scrollbar-width:none]">
          {TABS.map(([id, name]) => (
            <button key={id} type="button" onClick={() => onTab(id)} aria-pressed={id === tab} className={`h-9 shrink-0 whitespace-nowrap rounded-[8px] max-sm:!px-2.5 max-sm:!text-[14px] px-3 text-[15px] font-semibold transition-colors sm:px-3.5 ${id === tab ? "bg-blood text-white" : "text-white/70 hover:text-white"}`}>
              {name}
              {counts[id] != null && <span className="ml-1.5 font-medium tabular-nums opacity-75 max-sm:hidden">{many(counts[id])}</span>}
            </button>
          ))}
        </div>
        {tab === "trades" && <Kinds kind={kind} onKind={setKind} />}
      </div>
      {tab === "trades" && <Trades mint={mint} page={page} market={market} kind={kind} who={who} onWho={setWho} />}
      {tab === "traders" && <Traders mint={mint} market={market} onPick={show} />}
      {tab === "holders" && <Holders mint={mint} market={market} onPick={show} />}
      {tab === "clusters" && (
        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto [scrollbar-width:thin] lg:overflow-hidden">
          <ClusterMap report={safety ? (safety.forensics ?? EMPTY_FORENSICS) : null} onPick={show} />
        </div>
      )}
      {tab === "pools" && <Pools all={pools} market={market} />}
      {tab === "blocks" && <div className="min-h-0 flex-1 basis-0 overflow-y-auto [scrollbar-width:thin]"><Tape mint={mint} /></div>}
    </section>
  );
}

/** What stands at an address that is no coin. */
export function NoCoin({ mint }: { mint?: string }) {
  return (
    <main className="wrap pt-6 sm:pt-7">
      <section className="card grid justify-items-center px-6 py-16 text-center sm:py-24">
        <Pixels art={DROP} className="h-[102px]" />
        <h1 className="mt-7 font-display text-[clamp(1.9rem,4vw,2.75rem)] leading-[1.1]">Nobody knows this coin</h1>
        <p className="mt-3 max-w-[48ch] text-pretty text-[17px] leading-relaxed text-white/70">There is no coin at this address. Look for its name in the screener, or check the address.</p>
        {mint && <p className="mt-3 break-all font-mono text-[15px] text-white/50">{mint}</p>}
        <ButtonLink href="/screener" icon={ArrowLeft} className="mt-7">Back to the screener</ButtonLink>
      </section>
    </main>
  );
}

/** How long the market feed has before our own server is asked for the coin. */
const PATIENCE = 900;

/** The coin as the swap needs it: from the market feed, or from our server, which can read it from the chain. Undefined while
 *  it is looked up, null when there is none at this address. */
function useToken(mint: string, market: Market | null): Token | null | undefined {
  const [token, setToken] = useState<Token | null>();
  const known = market?.newer !== undefined;
  useEffect(() => {
    if (known) return;
    let timer: ReturnType<typeof setTimeout>;
    let gone = false;
    const look = async () => {
      const answer = await fetch(`/api/tokens/${mint}`, { signal: AbortSignal.timeout(12_000) }).catch(() => null);
      const found = answer?.ok ? ((await answer.json().catch(() => null)) as { token: Token } | null) : null;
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
  return { mint, symbol: market.symbol, name: market.name, image: market.icon, decimals: market.decimals, newer: market.newer, price: market.price };
}

/** Whether the coin is among the last ones that our node read out of the blocks. */
async function heard(mint: string): Promise<boolean> {
  const page = await fetch("/api/coins").then((answer) => (answer.ok ? (answer.json() as Promise<LaunchPage>) : null)).catch(() => null);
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
