"use client";

import { ArrowUp, CaretDown, X } from "@phosphor-icons/react";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import { plain, short } from "@/lib/format";
import type { Market } from "@/lib/market";
import { age, amount, dollars } from "@/lib/money";
import { type Trade, type Trades as Page, useTradesOf } from "@/lib/trades";
import { resolveWalletRoles, type WalletRoleBadge } from "@/lib/wallet-roles";
import { Button } from "../Button";
import { SolMark } from "../icons/BrandIcons";
import { WalletRoleIcons } from "../icons/WalletRoleIcons";
import styles from "./market.module.css";
import { Look, Price, useNow } from "./parts";
import { useWalletInspector, WalletTrigger } from "./WalletHoverCard";

const COLUMNS =
  "grid items-center gap-x-2 px-2.5 sm:px-3 grid-cols-[36px_minmax(0,1fr)_minmax(0,1fr)_82px_28px] md:grid-cols-[38px_36px_minmax(64px,0.85fr)_minmax(62px,0.85fr)_minmax(54px,0.7fr)_minmax(96px,1.08fr)_minmax(104px,1.1fr)_28px] 2xl:gap-x-3 2xl:px-4 2xl:grid-cols-[42px_38px_minmax(74px,0.85fr)_minmax(76px,0.9fr)_minmax(62px,0.72fr)_minmax(106px,1.1fr)_144px_30px]";
/** How long a trade counts as new. */
const NEW_MS = 2_500;
const BLANK = Array.from({ length: 14 }, (_, i) => i);

/** Which trades somebody wants to see. `least` is in dollars. */
export type Kind = { side: "all" | "buys" | "sells"; least: number };
export const EVERY: Kind = { side: "all", least: 0 };
const SIDES = [["all", "All"], ["buys", "Buys"], ["sells", "Sells"]] as const;
const SIZES = [[0, "Size"], [100, "$100+"], [500, "$500+"], [1_000, "$1K+"], [10_000, "$10K+"]] as const;

/** Chooses between buys and sells, and how large they have to be. */
export function Kinds({ kind, onKind }: { kind: Kind; onKind: (kind: Kind) => void }) {
  return (
    <div className="flex items-center gap-1.5">
      <div
        role="group"
        aria-label="Which trades"
        className="flex items-center overflow-hidden rounded-[6px] border border-white/10 bg-white/[0.04]"
      >
        {SIDES.map(([side, name]) => (
          <button
            key={side}
            type="button"
            onClick={() => onKind({ ...kind, side })}
            aria-pressed={kind.side === side}
            className={`h-[26px] px-2 text-[12px] font-semibold transition-colors ${
              kind.side === side ? "bg-white/[0.15] text-white" : "text-white/60 hover:text-white"
            }`}
          >
            {name}
          </button>
        ))}
      </div>
      <span className="relative">
        <select
          aria-label="Size of the trades"
          value={kind.least}
          onChange={(event) => onKind({ ...kind, least: Number(event.target.value) })}
          className={`h-[26px] cursor-pointer appearance-none rounded-[6px] border border-white/10 bg-white/[0.04] pl-2 pr-6 text-[12px] font-semibold transition-colors [color-scheme:dark] hover:border-white/25 hover:text-white ${
            kind.least ? "text-white" : "text-white/70"
          }`}
        >
          {SIZES.map(([least, name]) => (
            <option key={least} value={least}>
              {name}
            </option>
          ))}
        </select>
        <CaretDown
          size={11}
          weight="bold"
          aria-hidden
          className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 text-white/60"
        />
      </span>
    </div>
  );
}

/** Every trade of the coin, newest first. The list holds still under the mouse and as long as somebody reads further down. */
export function Trades({ mint, page: { trades: all, more, busy }, market, kind, who, onWho }: { mint: string; page: Page; market: Market | null; kind: Kind; who: string | null; onWho: (wallet: string | null) => void }) {
  const now = useNow();
  const inspector = useWalletInspector();
  const maker = market?.maker ?? inspector?.maker ?? null;
  const own = useTradesOf(mint, who);
  const trades = useMemo(() => {
    if (!all) return null;
    // One wallet's trades are asked for by themselves: most of them are older than what stands here.
    const list = who ? [...new Map([...(own ?? []), ...all.filter(({ trader }) => trader === who)].map((trade) => [trade.id, trade])).values()].sort((a, b) => b.at - a.at) : all;
    return list.filter(({ buy, usd }) => usd >= kind.least && (kind.side === "all" || buy === (kind.side === "buys")));
  }, [all, own, who, kind]);
  const whoFeedMarks = useMemo(() => {
    if (!who || !trades?.length) return undefined;
    const found = new Set<string>();
    for (const trade of trades) {
      if (trade.marks) {
        for (const mark of trade.marks) found.add(mark);
      }
    }
    return found.size ? [...found] : undefined;
  }, [who, trades]);
  const whoRoles = useMemo(() => {
    if (!who) return [] as WalletRoleBadge[];
    const node = inspector?.nodeByAddress.get(who);
    const cluster = node?.clusterId != null ? inspector?.clusterById.get(node.clusterId) : undefined;
    const clusterNumber =
      node?.clusterId != null
        ? (inspector?.clusterNumberById.get(node.clusterId) ?? node.clusterId + 1)
        : undefined;
    return resolveWalletRoles({
      address: who,
      myWallet: inspector?.myWallet,
      maker,
      node,
      cluster,
      clusterNumber,
      feedMarks: whoFeedMarks,
    });
  }, [who, inspector, maker, whoFeedMarks]);
  const [over, setOver] = useState(false);
  const [down, setDown] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const top = useRef<string | null>(null);
  const seen = useRef(new Map<string, number>());

  const still = over || down;
  const cut = still && trades ? Math.max(trades.findIndex(({ id }) => id === top.current), 0) : 0;
  const rows = trades?.slice(cut) ?? null;
  const waiting = cut;
  // What stands above the rows that were here before is new. Older ones that were asked for are not.
  const fold = rows?.findIndex(({ id }) => seen.current.has(id)) ?? -1;
  const most = Math.max(...(rows ?? []).map(({ usd }) => usd), 1);

  useEffect(() => {
    if (!still) top.current = trades?.[0]?.id ?? null;
    rows?.forEach(({ id }, i) => seen.current.has(id) || seen.current.set(id, i < fold ? Date.now() : 0));
  });

  const pick = (trader: string) => {
    onWho(who === trader ? null : trader);
    box.current?.scrollTo({ top: 0 });
  };
  const sum = (buy: boolean) => (rows ?? []).reduce((all, trade) => (trade.buy === buy ? all + trade.usd : all), 0);

  return (
    <>
      {who && rows && (
        <div className="flex min-h-[38px] flex-wrap items-center gap-x-3 gap-y-1.5 border-b border-white/10 px-2.5 py-1.5 text-[13px] sm:px-3">
          <WalletTrigger address={who} feedMarks={whoFeedMarks} className="inline-flex items-center gap-2">
            <button
              type="button"
              onClick={() => onWho(null)}
              className="flex h-7 items-center gap-1.5 rounded-[7px] bg-blood px-2.5 text-[12.5px] font-semibold transition-colors hover:bg-[#b51a24]"
            >
              <span className="font-mono">{short(who, 4)}</span>
              <X size={13} weight="bold" aria-label="Show every wallet" />
            </button>
            {whoRoles.length > 0 && <WalletRoleIcons roles={whoRoles} max={3} size={14} />}
          </WalletTrigger>
          <span className="tabular-nums text-white/65">
            {rows.length === 1 ? "1 trade" : `${rows.length} trades`}, bought <span className="font-semibold text-up">{dollars(sum(true))}</span>, sold <span className="font-semibold text-down">{dollars(sum(false))}</span>
          </span>
          <span className="ml-auto flex [&_a]:size-7 [&_a]:rounded-[6px]"><Look at={who} /></span>
        </div>
      )}
      <div
        ref={box}
        onScroll={(event) => setDown(event.currentTarget.scrollTop > 30)}
        onPointerEnter={(event) => setOver(event.pointerType === "mouse")}
        onPointerLeave={() => setOver(false)}
        className="relative min-h-0 flex-1 basis-0 overflow-y-auto [scrollbar-width:thin]"
      >
        <div className={`${COLUMNS} sticky top-0 z-10 h-8 border-b border-white/10 bg-[#161618] text-[12px] font-medium text-white/55`}>
          {waiting > 0 && (
            <button
              type="button"
              onClick={() => {
                setOver(false);
                setDown(false);
                box.current?.scrollTo({ top: 0 });
              }}
              aria-label={`Show ${waiting} new trades`}
              className="absolute right-1.5 top-1/2 z-10 flex h-6 -translate-y-1/2 items-center gap-1 rounded-[6px] bg-blood px-2 text-[12px] font-semibold tabular-nums text-white transition-colors hover:bg-[#b51a24]"
            >
              <ArrowUp size={12} weight="bold" /> {waiting} new
            </button>
          )}
          <span>Age</span>
          <span className="max-md:hidden">Side</span>
          <span className="text-right">USD</span>
          <span className="truncate text-right">{plain(market?.symbol ?? "", 14) || "Coins"}</span>
          <span className="inline-flex items-center justify-end gap-1 max-md:hidden"><SolMark size={10} />SOL</span>
          <span className="text-right max-md:hidden">Price</span>
          <span className="pl-3">Wallet</span>
          <span />
        </div>
        <ul>
          {rows
            ? rows.map((trade, i) => (
                <Row
                  key={trade.id}
                  trade={trade}
                  age={age((now - trade.at) / 1000)}
                  wide={Math.round((trade.usd / most) ** 0.75 * 100)}
                  fresh={i < fold || now - (seen.current.get(trade.id) ?? 0) < NEW_MS}
                  maker={maker}
                  inspector={inspector}
                  onPick={pick}
                />
              ))
            : BLANK.map((i) => (
                <li key={i} className={`${COLUMNS} h-[31px] border-b border-white/[0.06] text-[13px] text-white/25`}>
                  <span>-</span><span className="max-md:hidden">-</span><span className="text-right">-</span><span className="text-right">-</span><span className="text-right max-md:hidden">-</span><span className="text-right max-md:hidden">-</span><span className="pl-1">-</span><span />
                </li>
              ))}
        </ul>
        {rows && !rows.length && <p className="px-6 py-10 text-center text-[14px] text-white/60">{who ? (own ? "This wallet has no such trades." : "Looking for its trades.") : all?.length ? "No trade here is like that." : "Nobody has traded it yet."}</p>}
        {rows && more && !who && (
          <div className="grid place-items-center py-3">
            <Button look="quiet" onClick={() => void (busy || more())} className={`h-8 text-[13px] ${busy ? "opacity-60" : ""}`}>Show older</Button>
          </div>
        )}
        <div
          aria-hidden
          className="pointer-events-none sticky inset-x-0 bottom-0 h-5 bg-gradient-to-t from-panel to-transparent"
        />
      </div>
    </>
  );
}

type WalletInspector = ReturnType<typeof useWalletInspector>;

const Row = memo(function Row({
  trade: { tx, at, buy, usd, sol, amount: coins, price: paid, trader, marks },
  age,
  wide,
  fresh,
  maker,
  inspector,
  onPick,
}: {
  trade: Trade;
  age: string;
  wide: number;
  fresh: boolean;
  maker: string | null;
  inspector: WalletInspector;
  onPick: (trader: string) => void;
}) {
  const tone = buy ? "text-up" : "text-down";
  const creator = maker !== null && trader === maker;
  const node = inspector?.nodeByAddress.get(trader);
  const cluster = node?.clusterId != null ? inspector?.clusterById.get(node.clusterId) : undefined;
  const clusterNumber =
    node?.clusterId != null
      ? (inspector?.clusterNumberById.get(node.clusterId) ?? node.clusterId + 1)
      : undefined;
  const roles = resolveWalletRoles({
    address: trader,
    myWallet: inspector?.myWallet,
    maker,
    node,
    cluster,
    clusterNumber,
    feedMarks: marks,
    tradeUsd: usd,
  });
  return (
    <li className={`relative border-b border-white/[0.06] ${fresh ? styles.fresh : ""}`} style={{ "--light": buy ? "rgb(70 201 136 / 0.42)" : "rgb(240 69 79 / 0.42)" } as React.CSSProperties}>
      <span aria-hidden className={`absolute inset-y-0 left-0 ${buy ? "bg-up/[0.08]" : "bg-down/[0.09]"}`} style={{ width: `${wide}%` }} />
      <div className={`${COLUMNS} relative h-[31px] text-[13px] tabular-nums transition-colors hover:bg-white/[0.06]`}>
        <span title={new Date(at).toLocaleString("en-US")} className="text-white/60">{age}</span>
        <span className={`font-semibold max-md:hidden ${tone}`}>{buy ? "Buy" : "Sell"}</span>
        <span className={`truncate text-right font-semibold ${tone}`}><span className="sr-only md:hidden">{buy ? "Buy" : "Sell"} </span>{dollars(usd)}</span>
        <span className="truncate text-right">{amount(coins)}</span>
        <span className="truncate text-right max-md:hidden">{amount(sol)}</span>
        <span className={`whitespace-nowrap text-right max-md:hidden ${tone}`}><Price of={paid} /></span>
        <WalletTrigger
          address={trader}
          tradeUsd={usd}
          feedMarks={marks}
          className="flex min-w-0 items-center gap-1.5 pl-3"
        >
          <button
            type="button"
            onClick={() => onPick(trader)}
            aria-label={`Show only trades by ${trader}`}
            className={`h-[26px] min-w-0 truncate rounded-[5px] text-left font-mono text-[12.5px] transition-colors hover:underline focus-visible:-outline-offset-2 ${
              creator ? "font-semibold text-accent" : "text-white/85 hover:text-white"
            }`}
          >
            {short(trader, 4)}
          </button>
          {roles.length > 0 && <WalletRoleIcons roles={roles} max={2} size={13} />}
        </WalletTrigger>
        <span className="flex justify-end [&_a]:size-7 [&_a]:rounded-[6px]">
          <Look at={tx} kind="tx" />
        </span>
      </div>
    </li>
  );
});
