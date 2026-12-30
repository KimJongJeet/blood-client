"use client";

import { ArrowUp, CaretDown, X } from "@phosphor-icons/react";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import { plain, short } from "@/lib/format";
import type { Market } from "@/lib/market";
import { age, amount, dollars } from "@/lib/money";
import { type Trade, type Trades as Page, useTradesOf } from "@/lib/trades";
import { hasChart } from "@/lib/unread/merge";
import { resolveWalletRoles, type WalletRoleBadge } from "@/lib/wallet-roles";
import { Button } from "../Button";
import { SolMark } from "../icons/BrandIcons";
import { SpoofMaskMark, TerminalOriginMark } from "../icons/TerminalIcons";
import { WalletRoleIcons } from "../icons/WalletRoleIcons";
import styles from "./market.module.css";
import { Look, Price, useNow } from "./parts";
import { useWalletInspector, WalletTrigger } from "./WalletHoverCard";

const COLUMNS =
  "grid items-center gap-x-2 px-2.5 sm:px-3 xl:gap-x-3 xl:px-4 grid-cols-[32px_minmax(54px,0.78fr)_minmax(52px,0.78fr)_minmax(122px,1.5fr)_26px] md:grid-cols-[44px_42px_minmax(68px,0.9fr)_minmax(68px,0.9fr)_minmax(62px,0.8fr)_minmax(96px,1fr)_minmax(188px,1.5fr)_30px] 2xl:grid-cols-[48px_46px_minmax(76px,0.9fr)_minmax(78px,0.9fr)_minmax(68px,0.8fr)_minmax(106px,1fr)_minmax(210px,1.55fr)_32px]";
/** How long a trade counts as new. */
const NEW_MS = 2_500;
const BLANK = Array.from({ length: 14 }, (_, i) => i);

/** Which trades somebody wants to see. `least` is in dollars. */
export type Kind = { side: "all" | "buys" | "sells"; least: number; maskedOnly?: boolean };
export const EVERY: Kind = { side: "all", least: 0, maskedOnly: false };
const SIDES = [["all", "All"], ["buys", "Buys"], ["sells", "Sells"]] as const;
const SIZES = [[0, "Size"], [100, "$100+"], [500, "$500+"], [1_000, "$1K+"], [10_000, "$10K+"]] as const;

/** Chooses between buys and sells, minimum trade size, and caught masked-only trades. */
export function Kinds({
  kind,
  onKind,
  maskedCount,
}: {
  kind: Kind;
  onKind: (kind: Kind) => void;
  maskedCount?: number;
}) {
  const hasMaskedHits = Boolean(maskedCount && maskedCount > 0);
  const maskedActive = Boolean(kind.maskedOnly);

  return (
    <div className="flex shrink-0 items-center gap-1">
      <div
        role="group"
        aria-label="Filter trade side"
        className="flex h-[26px] items-center divide-x divide-white/[0.08] overflow-hidden rounded-[6px] border border-white/10 bg-white/[0.04]"
      >
        {SIDES.map(([side, name]) => {
          const active = kind.side === side;
          const activeTone =
            side === "buys"
              ? "bg-up/15 text-up"
              : side === "sells"
                ? "bg-down/15 text-down"
                : "bg-white/[0.14] text-white";
          return (
            <button
              key={side}
              type="button"
              onClick={() => onKind({ ...kind, side })}
              aria-pressed={active}
              className={`h-full px-2 text-[12px] font-semibold transition-colors focus-visible:-outline-offset-2 ${
                active ? activeTone : "text-white/60 hover:bg-white/[0.05] hover:text-white"
              }`}
            >
              {name}
            </button>
          );
        })}
      </div>
      <span className="relative shrink-0">
        <select
          aria-label="Minimum trade size"
          value={kind.least}
          onChange={(event) => onKind({ ...kind, least: Number(event.target.value) })}
          className={`h-[26px] cursor-pointer appearance-none rounded-[6px] border pl-2 pr-5 text-[12px] font-semibold tabular-nums transition-colors [color-scheme:dark] ${
            kind.least
              ? "border-accent/55 bg-[#2b070c] text-white hover:border-accent"
              : "border-white/10 bg-white/[0.04] text-white/70 hover:border-white/25 hover:text-white"
          }`}
        >
          {SIZES.map(([least, name]) => (
            <option key={least} value={least} className="bg-[#161618] text-white">
              {name}
            </option>
          ))}
        </select>
        <CaretDown
          size={10}
          weight="bold"
          aria-hidden
          className="pointer-events-none absolute right-1.5 top-1/2 -translate-y-1/2 text-white/55"
        />
      </span>
      <button
        type="button"
        onClick={() => onKind({ ...kind, maskedOnly: !maskedActive })}
        aria-pressed={maskedActive}
        aria-label={
          maskedActive
            ? "Showing only masked or spoofed trades. Click to show all trades."
            : hasMaskedHits
              ? `Filter to ${maskedCount} caught masked or spoofed trades`
              : "Filter to masked or spoofed trades"
        }
        title={
          maskedActive
            ? "Show all trades"
            : "Show only trades caught masking or spoofing another terminal"
        }
        className={`inline-flex h-[26px] shrink-0 items-center gap-1.5 rounded-[6px] border px-2 text-[12px] font-semibold transition-colors focus-visible:-outline-offset-2 ${
          maskedActive
            ? "border-[#fbbf24] bg-[#fbbf24] text-[#09090b]"
            : "border-white/12 bg-transparent text-white/65 hover:border-[#fbbf24]/45 hover:bg-[#fbbf24]/[0.08] hover:text-[#fde68a]"
        }`}
      >
        <SpoofMaskMark size={14} animate={hasMaskedHits && !maskedActive} />
        <span>Masked</span>
        {hasMaskedHits && (
          <span className={`tabular-nums ${maskedActive ? "text-[#09090b]" : "text-[#fbbf24]"}`}>
            {maskedCount}
          </span>
        )}
      </button>
    </div>
  );
}

/** Every trade of the coin, newest first. The list holds still under the mouse and as long as somebody reads further down. */
export function Trades({ mint, page: { trades: all, more, busy }, market, kind, who, onWho }: { mint: string; page: Page; market: Market | null; kind: Kind; who: string | null; onWho: (wallet: string | null) => void }) {
  const now = useNow();
  const inspector = useWalletInspector();
  const maker = market?.maker ?? inspector?.maker ?? null;
  const own = useTradesOf(mint, who);
  const walletTrades = useMemo(() => {
    if (!all) return null;
    if (!who) return all;
    // One wallet's trades are fetched separately so older fills beyond the recent page are included.
    return [
      ...new Map(
        [...(own ?? []), ...all.filter(({ trader }) => trader === who)].map((trade) => [trade.id, trade]),
      ).values(),
    ].sort((a, b) => b.at - a.at);
  }, [all, own, who]);
  const trades = useMemo(() => {
    if (!walletTrades) return null;
    return walletTrades.filter(
      ({ buy, usd, masked }) =>
        usd >= kind.least &&
        (kind.side === "all" || buy === (kind.side === "buys")) &&
        (!kind.maskedOnly || Boolean(masked)),
    );
  }, [walletTrades, kind]);
  const whoFeedMarks = useMemo(() => {
    if (!who || !walletTrades?.length) return undefined;
    const found = new Set<string>();
    for (const trade of walletTrades) {
      if (trade.marks) {
        for (const mark of trade.marks) found.add(mark);
      }
    }
    return found.size ? [...found] : undefined;
  }, [who, walletTrades]);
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

  useEffect(() => {
    setDown(false);
    box.current?.scrollTo({ top: 0 });
  }, [mint, who]);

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
  const sum = (buy: boolean) => (rows ?? []).reduce((total, trade) => (trade.buy === buy ? total + trade.usd : total), 0);
  const hasFilters = kind.side !== "all" || kind.least > 0 || Boolean(kind.maskedOnly);
  const hasRows = rows === null || rows.length > 0;

  return (
    <>
      {who && (
        <div className="flex min-h-[34px] shrink-0 flex-wrap items-center gap-x-2.5 gap-y-1 border-b border-white/10 bg-white/[0.02] px-2.5 py-1 text-[12px] sm:px-3 xl:px-4">
          <span className="text-white/50 max-sm:hidden">Wallet</span>
          <WalletTrigger
            address={who}
            feedMarks={whoFeedMarks}
            className="inline-flex min-w-0 items-center gap-1.5"
          >
            <span
              className={`font-mono text-[12px] font-semibold transition-colors hover:text-white ${
                maker !== null && who === maker ? "text-accent" : "text-bone"
              }`}
            >
              {short(who, 4)}
            </span>
            {whoRoles.length > 0 && <WalletRoleIcons roles={whoRoles} max={3} size={13} />}
          </WalletTrigger>
          <span className="-ml-1.5 flex shrink-0 [&_a]:size-6 [&_a]:rounded-[6px]">
            <Look at={who} />
          </span>
          {rows && (
            <>
              <span aria-hidden className="text-white/20 max-sm:hidden">
                ·
              </span>
              <span className="tabular-nums text-white/60">
                {rows.length === 1 ? "1 trade" : `${rows.length} trades`}
                <span aria-hidden className="mx-1.5 text-white/25">
                  ·
                </span>
                Bought <span className="font-semibold text-up">{dollars(sum(true))}</span>
                <span aria-hidden className="mx-1.5 text-white/25">
                  ·
                </span>
                Sold <span className="font-semibold text-down">{dollars(sum(false))}</span>
              </span>
            </>
          )}
          <div className="ml-auto flex shrink-0 items-center gap-1">
            <button
              type="button"
              onClick={() => onWho(null)}
              aria-label={`Clear wallet filter for ${short(who, 4)}`}
              className="inline-flex h-6 items-center gap-1 rounded-[5px] border border-white/15 bg-white/[0.04] px-2 text-[12px] font-semibold text-white/75 transition-colors hover:border-blood hover:bg-blood hover:text-white"
            >
              <X size={11} weight="bold" aria-hidden />
              <span>Clear</span>
            </button>
          </div>
        </div>
      )}
      <div className="relative flex min-h-0 flex-1 basis-0 flex-col">
        <div
          ref={box}
          onScroll={(event) => setDown(event.currentTarget.scrollTop > 30)}
          onPointerEnter={(event) => setOver(event.pointerType === "mouse")}
          onPointerLeave={() => setOver(false)}
          className="relative flex min-h-0 flex-1 basis-0 flex-col overflow-y-auto [scrollbar-width:thin]"
        >
          <div className={`${COLUMNS} sticky top-0 z-10 h-8 shrink-0 border-b border-white/10 bg-[#161618] text-[12px] font-medium text-white/55`}>
            {waiting > 0 && (
              <button
                type="button"
                onClick={() => {
                  setOver(false);
                  setDown(false);
                  top.current = trades?.[0]?.id ?? null;
                  box.current?.scrollTo({ top: 0 });
                }}
                aria-label={`Show ${waiting} new trades`}
                className="absolute right-1.5 top-1/2 z-10 flex h-6 -translate-y-1/2 items-center gap-1 rounded-[6px] bg-blood px-2 text-[12px] font-semibold tabular-nums text-white shadow-[0_4px_12px_rgba(0,0,0,0.45)] transition-colors hover:bg-[#b51a24]"
              >
                <ArrowUp size={12} weight="bold" aria-hidden /> {waiting} new
              </button>
            )}
            <span>Age</span>
            <span className="max-md:hidden">Side</span>
            <span className="text-right">USD</span>
            <span className="truncate text-right">{plain(market?.symbol ?? "", 14) || "Coins"}</span>
            <span className="inline-flex items-center justify-end gap-1 max-md:hidden">
              <SolMark size={11} className="inline-block shrink-0" />
              SOL
            </span>
            <span className="pr-2 text-right max-md:hidden">Price</span>
            <span className="pl-2 md:pl-4">Wallet</span>
            <span />
          </div>
          {hasRows ? (
            <ul className={rows && more && !who ? undefined : "pb-5"}>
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
                    <li key={i} className={`${COLUMNS} h-[32px] border-b border-white/[0.06] text-[13px] text-white/25`}>
                      <span>-</span>
                      <span className="max-md:hidden">-</span>
                      <span className="text-right">-</span>
                      <span className="text-right">-</span>
                      <span className="text-right max-md:hidden">-</span>
                      <span className="text-right max-md:hidden">-</span>
                      <span className="pl-2 md:pl-4">-</span>
                      <span />
                    </li>
                  ))}
            </ul>
          ) : (
            <div className="flex flex-1 flex-col items-center justify-center px-5 py-6 text-center">
              <p className="text-[13px] text-white/60">
                {!hasChart(market)
                  ? market?.elsewhere && "No trades to show."
                  : who
                  ? own
                    ? hasFilters
                      ? "No matching trades for this wallet."
                      : "No trades recorded for this wallet."
                    : "Loading wallet trades..."
                  : kind.maskedOnly
                    ? "No masked or spoofed trades recorded yet."
                    : all?.length
                      ? "No trades match the current filters."
                      : "No trades recorded yet."}
              </p>
            </div>
          )}
          {rows && rows.length > 0 && more && !who && (
            <div className="grid shrink-0 place-items-center pb-6 pt-3">
              <Button look="quiet" onClick={() => void (busy || more())} className={`!h-8 !px-3.5 !text-[12.5px] ${busy ? "opacity-60" : ""}`}>Show older</Button>
            </div>
          )}
        </div>
        {hasRows && (
          <div
            aria-hidden
            className="pointer-events-none absolute inset-x-0 bottom-0 z-[5] h-6 bg-gradient-to-t from-panel via-panel/75 to-transparent"
          />
        )}
      </div>
    </>
  );
}

type WalletInspector = ReturnType<typeof useWalletInspector>;

const Row = memo(function Row({
  trade: { tx, at, buy, usd, sol, amount: coins, price: paid, trader, marks, origin, masked, maskKind },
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
  const isMaskedRow = Boolean(masked);
  return (
    <li
      className={`relative border-b border-white/[0.06] ${fresh ? styles.fresh : ""} ${
        isMaskedRow ? "bg-[#fbbf24]/[0.08] shadow-[inset_3px_0_0_#fbbf24]" : ""
      }`}
      style={{ "--light": buy ? "rgb(70 201 136 / 0.42)" : "rgb(240 69 79 / 0.42)" } as React.CSSProperties}
    >
      <span aria-hidden className={`absolute inset-y-0 left-0 ${buy ? "bg-up/[0.08]" : "bg-down/[0.09]"}`} style={{ width: `${wide}%` }} />
      <div className={`${COLUMNS} relative h-[32px] text-[13px] tabular-nums transition-colors hover:bg-white/[0.06]`}>
        <span title={new Date(at).toLocaleString("en-US")} className="text-white/60">{age}</span>
        <span className={`font-semibold max-md:hidden ${tone}`}>{buy ? "Buy" : "Sell"}</span>
        <span className={`truncate text-right font-semibold ${tone}`}><span className="sr-only md:hidden">{buy ? "Buy" : "Sell"} </span>{dollars(usd)}</span>
        <span className="truncate text-right">{amount(coins)}</span>
        <span className="truncate text-right max-md:hidden">{amount(sol)}</span>
        <span className={`whitespace-nowrap pr-2 text-right max-md:hidden ${tone}`}><Price of={paid} /></span>
        <WalletTrigger
          address={trader}
          tradeUsd={usd}
          feedMarks={marks}
          tradeOrigin={origin}
          tradeMasked={masked}
          tradeMaskKind={maskKind}
          className="flex min-w-0 items-center gap-1.5 pl-2 md:pl-4"
        >
          <TerminalOriginMark
            origin={origin}
            masked={masked}
            maskKind={maskKind}
            size={15}
            showSpoofGlyph={isMaskedRow}
            showDecoyLogo={isMaskedRow}
            disableTooltip
          />
          <button
            type="button"
            onClick={() => onPick(trader)}
            aria-label={`Show only trades by ${trader}`}
            className={`h-[26px] min-w-0 truncate rounded-[5px] text-left font-mono text-[12px] md:text-[12.5px] transition-colors hover:underline focus-visible:-outline-offset-2 ${
              creator ? "font-semibold text-accent" : "text-white/85 hover:text-white"
            }`}
          >
            <span className="md:hidden">{short(trader, 3)}</span>
            <span className="hidden md:inline">{short(trader, 4)}</span>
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
