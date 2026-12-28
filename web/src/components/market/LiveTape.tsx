"use client";

import { ArrowUp } from "@phosphor-icons/react";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import { short } from "@/lib/format";
import type { Market } from "@/lib/market";
import { age, amount, dollars } from "@/lib/money";
import type { SafetyReport } from "@/lib/more";
import { type Trade, type Trades as TradesPage, useTradesOf } from "@/lib/trades";
import { SolMark } from "../icons/BrandIcons";
import styles from "./market.module.css";
import { Price, useNow } from "./parts";

type TapeFilter = "all" | "mine" | "dev" | "bundlers" | "whales";
type AmountUnit = "sol" | "usd";

const FILTERS: readonly [id: TapeFilter, label: string][] = [
  ["all", "All"],
  ["mine", "Mine"],
  ["dev", "Dev"],
  ["bundlers", "Bundlers"],
  ["whales", "Whales"],
];

const COLUMNS =
  "grid items-center gap-x-2 px-2.5 grid-cols-[minmax(48px,0.78fr)_minmax(52px,0.82fr)_minmax(0,1.35fr)_30px]";

/** Duration in ms a newly arrived trade row stays highlighted. */
const NEW_MS = 2_500;
/** Cap rendered DOM rows so the live tape stays 60fps beside the chart. */
const MAX_ROWS = 150;
const WHALE_FILTER_USD = 500;
const WHALE_MARK_USD = 1_000;
const BLANK = Array.from({ length: 24 }, (_, i) => i);

type RoleMark = { text: string; tone: string; title: string };

/** Compact SOL amount without a trailing unit (the column header shows SOL). */
function compactSol(n: number | null): string {
  if (n === null || !Number.isFinite(n)) return "-";
  if (n === 0) return "0";
  const abs = Math.abs(n);
  if (abs < 0.001) return "<0.001";
  if (abs < 0.1) return abs.toFixed(3);
  if (abs < 100) return abs.toFixed(2);
  if (abs < 1_000) return abs.toFixed(1);
  return amount(abs);
}

/** High-density live trade stream designed to sit beside the chart on desktop. */
export function LiveTape({
  mint,
  page: { trades: all },
  market,
  sol,
  safety,
  myWallet,
  onPickWallet,
}: {
  mint: string;
  page: TradesPage;
  market: Market | null;
  sol: number | null;
  safety: SafetyReport | null;
  myWallet: string | null;
  onPickWallet: (wallet: string) => void;
}) {
  const now = useNow();
  const [filter, setFilter] = useState<TapeFilter>("all");
  const [unit, setUnit] = useState<AmountUnit>("sol");
  const [over, setOver] = useState(false);
  const [down, setDown] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const top = useRef<string | null>(null);
  const seen = useRef(new Map<string, number>());

  const activeFilter: TapeFilter = filter === "mine" && !myWallet ? "all" : filter;

  // When filtering specifically by own wallet or creator, also pull that wallet's history so older trades appear.
  const focusedWallet =
    activeFilter === "mine"
      ? myWallet
      : activeFilter === "dev"
        ? (market?.maker ?? null)
        : null;
  const focusedTrades = useTradesOf(mint, focusedWallet);

  const bundlers = useMemo(() => {
    const set = new Set<string>();
    const forensics = safety?.forensics;
    if (!forensics) return set;
    for (const wallet of forensics.block0Bundlers.wallets) set.add(wallet);
    for (const wallet of forensics.delayedBundlers.wallets) set.add(wallet);
    return set;
  }, [safety]);

  const trades = useMemo(() => {
    if (!all) return null;
    if (activeFilter === "mine" || activeFilter === "dev") {
      if (!focusedWallet) return [];
      const merged = new Map<string, Trade>();
      for (const trade of focusedTrades ?? []) merged.set(trade.id, trade);
      for (const trade of all) {
        if (trade.trader === focusedWallet) merged.set(trade.id, trade);
      }
      return [...merged.values()].sort((a, b) => b.at - a.at);
    }
    if (activeFilter === "bundlers") {
      if (!bundlers.size) return [];
      return all.filter((trade) => bundlers.has(trade.trader));
    }
    if (activeFilter === "whales") {
      return all.filter((trade) => trade.usd >= WHALE_FILTER_USD);
    }
    return all;
  }, [all, activeFilter, focusedWallet, focusedTrades, bundlers]);

  const scopeKey = `${mint}:${activeFilter}`;
  const scopeRef = useRef(scopeKey);
  const scopeChanged = scopeRef.current !== scopeKey;

  const still = !scopeChanged && (over || down);
  const cut =
    still && trades ? Math.max(trades.findIndex(({ id }) => id === top.current), 0) : 0;
  const rows = trades ? trades.slice(cut, cut + MAX_ROWS) : null;
  const waiting = cut;
  const fold = scopeChanged ? -1 : (rows?.findIndex(({ id }) => seen.current.has(id)) ?? -1);
  const most = Math.max(...(rows ?? []).map(({ usd }) => usd), 1);

  useEffect(() => {
    if (scopeRef.current !== scopeKey) {
      scopeRef.current = scopeKey;
      seen.current.clear();
      top.current = trades?.[0]?.id ?? null;
      setDown(false);
      box.current?.scrollTo({ top: 0 });
      rows?.forEach(({ id }) => seen.current.set(id, 0));
      return;
    }
    if (!still) top.current = trades?.[0]?.id ?? null;
    rows?.forEach(({ id }, i) => {
      if (!seen.current.has(id)) seen.current.set(id, i < fold ? Date.now() : 0);
    });
  });

  const snapToTop = () => {
    setOver(false);
    setDown(false);
    top.current = trades?.[0]?.id ?? null;
    box.current?.scrollTo({ top: 0 });
  };

  const supply = market?.supply && market.supply > 0 ? market.supply : null;
  const maker = market?.maker ?? null;

  const emptyMessage =
    activeFilter === "mine"
      ? focusedTrades
        ? "No trades from your wallet yet."
        : "Loading wallet trades."
      : activeFilter === "dev"
        ? !maker
          ? "Creator wallet unknown."
          : focusedTrades
            ? "No creator trades seen."
            : "Loading creator trades."
        : activeFilter === "bundlers"
          ? safety
            ? "No bundler trades seen."
            : "Checking bundlers."
          : activeFilter === "whales"
            ? "No $500+ trades yet."
            : "No trades yet.";

  return (
    <section
      aria-label="Live trade tape"
      className="flex h-full min-h-0 w-full flex-col overflow-hidden bg-panel"
    >
      {/* Compact top filter bar + SOL/USD amount unit toggle (36px exact height to align with Chart toolbar) */}
      <div className="flex h-[36px] shrink-0 items-center justify-between gap-1 border-b border-white/10 px-1.5">
        <div
          role="group"
          aria-label="Filter live trades"
          className="flex min-w-0 items-center gap-0.5 overflow-x-auto [scrollbar-width:none]"
        >
          {FILTERS.map(([id, label]) => {
            const disabled = id === "mine" && !myWallet;
            const active = activeFilter === id;
            return (
              <button
                key={id}
                type="button"
                disabled={disabled}
                aria-pressed={active}
                title={disabled ? "Connect wallet to view your trades" : undefined}
                onClick={() => setFilter(id)}
                className={`relative h-[24px] shrink-0 rounded-[5px] px-1.5 text-[11px] font-semibold transition-colors focus-visible:-outline-offset-2 ${
                  active
                    ? "bg-white/[0.09] text-white"
                    : disabled
                      ? "cursor-not-allowed text-white/25"
                      : "text-white/60 hover:bg-white/[0.07] hover:text-white"
                }`}
              >
                {label}
                {active && (
                  <span aria-hidden className="absolute inset-x-1 bottom-0 h-[2px] rounded-full bg-blood" />
                )}
              </button>
            );
          })}
        </div>

        <button
          type="button"
          onClick={() => setUnit((current) => (current === "sol" ? "usd" : "sol"))}
          aria-label={`Showing amounts in ${unit.toUpperCase()}. Switch to ${unit === "sol" ? "USD" : "SOL"}`}
          title={unit === "sol" ? "Showing SOL (click for USD)" : "Showing USD (click for SOL)"}
          className="inline-flex h-[24px] w-[26px] shrink-0 items-center justify-center rounded-[5px] border border-white/15 bg-white/[0.04] text-[11.5px] font-semibold tabular-nums text-white/80 transition-colors hover:border-accent/60 hover:text-white"
        >
          {unit === "sol" ? <SolMark size={12} /> : "$"}
        </button>
      </div>

      {/* Scrollable trade list — freezes while hovered or scrolled down */}
      <div
        ref={box}
        onScroll={(event) => setDown(event.currentTarget.scrollTop > 24)}
        onPointerEnter={(event) => setOver(event.pointerType === "mouse")}
        onPointerLeave={() => setOver(false)}
        className="relative min-h-0 flex-1 basis-0 overflow-y-auto [scrollbar-width:thin]"
      >
        <div
          className={`${COLUMNS} sticky top-0 z-10 h-7 border-b border-white/10 bg-[#161618] text-[11px] font-medium text-white/65`}
        >
          {unit === "sol" ? (
            <span className="inline-flex items-center justify-end gap-1">
              <SolMark size={10} />
              SOL
            </span>
          ) : (
            <span className="text-right">USD</span>
          )}
          <span className="text-right">{supply ? "MC" : "Price"}</span>
          <span className="pl-1.5">Trader</span>
          <span className="text-right">Age</span>

          {waiting > 0 && (
            <button
              type="button"
              onClick={snapToTop}
              aria-label={`Show ${waiting} new trades`}
              className="absolute right-1.5 top-1/2 z-10 flex h-[22px] -translate-y-1/2 items-center gap-1 rounded-[5px] bg-blood px-1.5 text-[11px] font-semibold tabular-nums text-white shadow-[0_4px_12px_rgba(0,0,0,0.45)] transition-colors hover:bg-[#b51a24]"
            >
              <ArrowUp size={11} weight="bold" /> {waiting} new
            </button>
          )}
        </div>

        <ul>
          {rows
            ? rows.map((trade, i) => {
                const role = roleOf(trade, myWallet, maker, bundlers);
                const tradeSol =
                  trade.sol !== null && trade.sol !== undefined
                    ? trade.sol
                    : sol && sol > 0
                      ? trade.usd / sol
                      : null;
                const amtText = unit === "sol" ? compactSol(tradeSol) : dollars(trade.usd);
                const wide = Math.round((trade.usd / most) ** 0.75 * 100);
                const fresh =
                  !scopeChanged && (i < fold || now - (seen.current.get(trade.id) ?? 0) < NEW_MS);
                return (
                  <TapeRow
                    key={trade.id}
                    trade={trade}
                    amtText={amtText}
                    supply={supply}
                    ageText={age((now - trade.at) / 1000)}
                    wide={wide}
                    fresh={fresh}
                    role={role}
                    onPickWallet={onPickWallet}
                  />
                );
              })
            : BLANK.map((i) => (
                <li
                  key={i}
                  className={`${COLUMNS} h-[29px] border-b border-white/[0.06] text-[12.5px] text-white/20`}
                >
                  <span>-</span>
                  <span className="text-right">-</span>
                  <span className="pl-1">-</span>
                  <span className="text-right">-</span>
                </li>
              ))}
        </ul>

        {rows && rows.length === 0 && (
          <p className="px-4 py-12 text-center text-[13px] text-white/60">{emptyMessage}</p>
        )}
        <div
          aria-hidden
          className="pointer-events-none sticky inset-x-0 bottom-0 h-5 bg-gradient-to-t from-panel to-transparent"
        />
      </div>
    </section>
  );
}

/** Resolves the highest-priority bare monospace role mark for a trade row. */
function roleOf(
  trade: Trade,
  myWallet: string | null,
  maker: string | null,
  bundlers: ReadonlySet<string>,
): RoleMark | null {
  if (myWallet && trade.trader === myWallet) {
    return { text: "YOU", tone: "text-white", title: "Your connected wallet" };
  }
  if (maker && trade.trader === maker) {
    return { text: "DEV", tone: "text-accent", title: "Token creator" };
  }
  if (bundlers.has(trade.trader)) {
    return { text: "BND", tone: "text-[#f59e0b]", title: "Detected launch bundler" };
  }
  if (trade.marks?.includes("sniper")) {
    return { text: "SNP", tone: "text-white/60", title: "Early sniper wallet" };
  }
  if (trade.usd >= WHALE_MARK_USD) {
    return { text: "WHL", tone: "text-white/70", title: "$1,000+ whale trade" };
  }
  return null;
}

const TapeRow = memo(function TapeRow({
  trade: { at, buy, price: paid, trader },
  amtText,
  supply,
  ageText,
  wide,
  fresh,
  role,
  onPickWallet,
}: {
  trade: Trade;
  amtText: string;
  supply: number | null;
  ageText: string;
  wide: number;
  fresh: boolean;
  role: RoleMark | null;
  onPickWallet: (wallet: string) => void;
}) {
  const tone = buy ? "text-up" : "text-down";
  const mc = supply !== null ? paid * supply : null;

  return (
    <li
      className={`relative border-b border-white/[0.06] ${fresh ? styles.fresh : ""}`}
      style={
        {
          "--light": buy ? "rgb(70 201 136 / 0.42)" : "rgb(240 69 79 / 0.42)",
        } as React.CSSProperties
      }
    >
      <span
        aria-hidden
        className={`pointer-events-none absolute inset-y-0 left-0 ${buy ? "bg-up/[0.08]" : "bg-down/[0.09]"}`}
        style={{ width: `${wide}%` }}
      />
      <div
        className={`${COLUMNS} relative h-[29px] text-[12.5px] tabular-nums transition-colors hover:bg-white/[0.06]`}
      >
        <span className={`truncate text-right font-semibold ${tone}`}>
          <span className="sr-only">{buy ? "Buy" : "Sell"} </span>
          {amtText}
        </span>
        <span className="truncate text-right text-white/80">
          {mc !== null ? dollars(mc) : <Price of={paid} />}
        </span>
        <span className="flex min-w-0 items-center gap-1 pl-1.5">
          <button
            type="button"
            onClick={() => onPickWallet(trader)}
            title={`${trader}. Filter trades by this wallet`}
            className="min-w-0 truncate rounded-[4px] py-0.5 text-left font-mono text-[11.5px] text-white/80 transition-colors hover:text-white hover:underline focus-visible:-outline-offset-2"
          >
            {short(trader, 3)}
          </button>
          {role && (
            <span
              title={role.title}
              className={`shrink-0 font-mono text-[10px] font-semibold tracking-tight ${role.tone}`}
            >
              {role.text}
            </span>
          )}
        </span>
        <span
          title={new Date(at).toLocaleString("en-US")}
          className="text-right text-[11.5px] text-white/60"
        >
          {ageText}
        </span>
      </div>
    </li>
  );
});
