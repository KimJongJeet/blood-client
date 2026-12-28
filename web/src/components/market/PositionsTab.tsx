"use client";

import { Wallet } from "@phosphor-icons/react";
import { plain, short } from "@/lib/format";
import type { Market } from "@/lib/market";
import { age, amount, dollars, percent } from "@/lib/money";
import type { WalletPosition } from "@/lib/position";
import type { Trade } from "@/lib/trades";
import { Button } from "../Button";
import { Face, Look, Price, Quiet, useNow } from "./parts";

const POSITION_COLS =
  "grid min-w-[700px] items-center gap-x-3 px-3 sm:px-4 grid-cols-[minmax(112px,1.2fr)_minmax(86px,0.9fr)_minmax(86px,0.9fr)_minmax(96px,1fr)_minmax(92px,0.95fr)_minmax(94px,1fr)_148px]";

const TRADE_COLS =
  "grid items-center gap-x-2 px-3 sm:gap-x-3 sm:px-4 grid-cols-[40px_42px_minmax(0,1fr)_minmax(0,1fr)_34px] md:grid-cols-[44px_46px_minmax(0,0.9fr)_minmax(0,0.9fr)_minmax(0,1fr)_minmax(0,1fr)_34px]";

const BLANK = Array.from({ length: 6 }, (_, i) => i);

function solDigits(n: number | null, signed = false): string {
  if (n === null || !Number.isFinite(n)) return "-";
  const abs = Math.abs(n);
  if (abs === 0) return "0";
  const prefix = signed ? (n > 0 ? "+" : "-") : n < 0 ? "-" : "";
  if (abs < 0.001) return `${prefix}<0.001`;
  if (abs < 0.1) return `${prefix}${abs.toFixed(3)}`;
  if (abs < 100) return `${prefix}${abs.toFixed(2)}`;
  if (abs < 1_000) return `${prefix}${abs.toFixed(1)}`;
  return `${prefix}${amount(abs)}`;
}

function signedDollars(n: number): string {
  if (!Number.isFinite(n) || Math.abs(n) < 0.005) return "$0";
  return n > 0 ? `+${dollars(n)}` : dollars(n);
}

/** Live connected-wallet position ledger, quick-sell actions, and personal trade fills on this coin. */
export function PositionsTab({
  mint,
  market,
  symbol,
  connected,
  walletAddress,
  position,
  myTrades,
  onConnect,
  onQuickSell,
}: {
  mint: string;
  market: Market | null;
  symbol: string;
  connected: boolean;
  walletAddress: string | null;
  position: WalletPosition;
  myTrades: Trade[] | null;
  onConnect: () => void;
  onQuickSell: (pct: number) => void;
}) {
  const now = useNow();
  const ticker = plain(symbol, 14) || short(mint, 4);

  if (!connected) {
    return (
      <div className="grid min-h-0 flex-1 place-items-center px-6 py-14 text-center">
        <div className="flex max-w-[360px] flex-col items-center">
          <Wallet size={28} weight="bold" aria-hidden className="text-accent" />
          <h3 className="mt-3 text-[16px] font-semibold text-white">Track your live position</h3>
          <p className="mt-1.5 text-[14px] leading-relaxed text-white/60">
            Connect your wallet to see cost basis, average buy market cap, realized &amp; unrealized
            PnL, and one-click sell actions.
          </p>
          <Button onClick={onConnect} icon={Wallet} className="mt-5 !h-10 !text-[15px]">
            Connect wallet
          </Button>
        </div>
      </div>
    );
  }

  const hasCostBasis = position.boughtUsd > 0;
  const flatPnl = hasCostBasis && Math.abs(position.totalPnlUsd) < 0.005;
  const pnlTone = !hasCostBasis
    ? "text-white/40"
    : flatPnl
      ? "text-white/65"
      : position.totalPnlUsd > 0
        ? "text-up"
        : "text-down";

  const realizedTone =
    Math.abs(position.realizedUsd) < 0.005
      ? "text-white/60"
      : position.realizedUsd > 0
        ? "text-up"
        : "text-down";
  const unrealizedTone =
    Math.abs(position.unrealizedUsd) < 0.005
      ? "text-white/60"
      : position.unrealizedUsd > 0
        ? "text-up"
        : "text-down";

  const supply = market?.supply && market.supply > 0 ? market.supply : null;
  const supplyShare =
    supply !== null && position.holdingTokens > 0
      ? (position.holdingTokens / supply) * 100
      : null;

  const remainingTop =
    position.holdingSol !== null
      ? `${solDigits(position.holdingSol)} SOL`
      : position.holdingUsd > 0
        ? dollars(position.holdingUsd)
        : "0 SOL";

  const pnlTop = !hasCostBasis
    ? "-"
    : position.totalPnlSol !== null
      ? `${solDigits(position.totalPnlSol, true)} SOL`
      : signedDollars(position.totalPnlUsd);

  const pnlSub = !hasCostBasis ? "-" : flatPnl ? "0%" : percent(position.pnlPct);

  return (
    <div className="relative flex min-h-0 flex-1 basis-0 flex-col overflow-y-auto [scrollbar-width:thin]">
      {/* Bare wallet & PnL breakdown strip */}
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 border-b border-white/10 bg-white/[0.02] px-3 py-1.5 text-[13px] tabular-nums text-white/60 sm:px-4">
        <div className="flex items-center gap-1.5">
          <span className="text-white/50">Wallet</span>
          <span className="font-mono text-[13px] text-white/85">
            {walletAddress ? short(walletAddress, 4) : "-"}
          </span>
          {walletAddress && <Look at={walletAddress} />}
        </div>

        {hasCostBasis && (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[12.5px]">
            <span>
              Realized{" "}
              <span className={`font-semibold ${realizedTone}`}>
                {signedDollars(position.realizedUsd)}
              </span>
            </span>
            <span aria-hidden className="text-white/25">
              ·
            </span>
            <span>
              Unrealized{" "}
              <span className={`font-semibold ${unrealizedTone}`}>
                {signedDollars(position.unrealizedUsd)}
              </span>
            </span>
          </div>
        )}
      </div>

      {/* Active position summary table */}
      <div className="shrink-0 overflow-x-auto border-b border-white/10 [scrollbar-width:thin]">
        <div
          className={`${POSITION_COLS} h-9 border-b border-white/10 bg-[#161618] text-[13px] text-white/60`}
        >
          <span>Token</span>
          <span className="text-right">Bought</span>
          <span className="text-right">Sold</span>
          <span className="text-right">Remaining</span>
          <span className="text-right">Avg Buy MC</span>
          <span className="text-right">PnL</span>
          <span className="text-right">Actions</span>
        </div>

        <div className={`${POSITION_COLS} h-[60px] bg-panel text-[14px] tabular-nums`}>
          {/* Token */}
          <span className="flex min-w-0 items-center gap-2.5">
            <Face sources={[market?.icon]} className="size-8 rounded-[8px]" />
            <span className="min-w-0 leading-[1.25]">
              <span className="block truncate font-semibold text-white">{ticker}</span>
              <span className="block truncate text-[12px] text-white/50">
                {supplyShare !== null
                  ? `${supplyShare < 0.01 ? "<0.01%" : percent(supplyShare, false)} supply`
                  : position.tradeCount > 0
                    ? `${position.tradeCount} ${position.tradeCount === 1 ? "fill" : "fills"}`
                    : "No open balance"}
              </span>
            </span>
          </span>

          {/* Bought */}
          <TwoLine
            top={`${solDigits(position.boughtSol)} SOL`}
            bottom={dollars(position.boughtUsd)}
            tone={position.boughtUsd > 0 ? "text-white" : "text-white/40"}
          />

          {/* Sold */}
          <TwoLine
            top={`${solDigits(position.soldSol)} SOL`}
            bottom={dollars(position.soldUsd)}
            tone={position.soldUsd > 0 ? "text-white" : "text-white/40"}
          />

          {/* Remaining */}
          <TwoLine
            top={remainingTop}
            bottom={
              position.holdingTokens > 0 ? `${amount(position.holdingTokens)} ${ticker}` : "0"
            }
            tone={position.holdingTokens > 0 ? "text-white" : "text-white/40"}
            title={
              position.holdingTokens > 0
                ? `${amount(position.holdingTokens)} ${ticker} (${dollars(position.holdingUsd)})`
                : undefined
            }
          />

          {/* Avg Buy MC */}
          <span className="min-w-0 text-right leading-[1.25]">
            <span
              className={`block truncate font-semibold ${
                position.avgBuyCap !== null ? "text-white" : "text-white/40"
              }`}
            >
              <Quiet>{dollars(position.avgBuyCap)}</Quiet>
            </span>
            <span className="block truncate text-[12px] text-white/50">
              {position.avgBuyPrice !== null ? <Price of={position.avgBuyPrice} /> : "-"}
            </span>
          </span>

          {/* PnL */}
          <TwoLine
            top={pnlTop}
            bottom={pnlSub}
            tone={pnlTone}
            bottomTone={hasCostBasis ? pnlTone : "text-white/35"}
            title={
              hasCostBasis
                ? `Total ${signedDollars(position.totalPnlUsd)} · Realized ${signedDollars(position.realizedUsd)} · Unrealized ${signedDollars(position.unrealizedUsd)}`
                : "No buy trades recorded for cost basis"
            }
          />

          {/* Quick-sell interactive actions */}
          <span className="flex items-center justify-end gap-1.5">
            {position.holdingTokens > 0 ? (
              <>
                <button
                  type="button"
                  onClick={() => onQuickSell(50)}
                  className="h-8 rounded-[8px] border border-white/15 bg-white/[0.04] px-2.5 text-[12px] font-semibold text-white/85 transition-colors hover:border-down/70 hover:bg-down/15 hover:text-white"
                >
                  Sell 50%
                </button>
                <button
                  type="button"
                  onClick={() => onQuickSell(100)}
                  className="h-8 rounded-[8px] border border-down/50 bg-down/15 px-2.5 text-[12px] font-semibold text-down transition-colors hover:border-down hover:bg-down hover:text-white"
                >
                  Sell 100%
                </button>
              </>
            ) : (
              <span className="text-[13px] text-white/35">-</span>
            )}
          </span>
        </div>
      </div>

      {/* Wallet trade history on this coin */}
      <div className="flex items-center justify-between gap-3 border-b border-white/[0.08] bg-white/[0.02] px-3 py-2 text-[13px] sm:px-4">
        <span className="font-semibold text-white/85">
          Your trades
          {myTrades && (
            <span className="ml-1.5 font-normal tabular-nums text-white/50">
              {myTrades.length}
            </span>
          )}
        </span>
      </div>

      <div
        className={`${TRADE_COLS} sticky top-0 z-10 h-9 border-b border-white/10 bg-[#161618] text-[13px] text-white/60`}
      >
        <span>Age</span>
        <span>Side</span>
        <span className="text-right max-md:hidden">SOL</span>
        <span className="text-right">USD</span>
        <span className="truncate text-right max-md:hidden">Tokens</span>
        <span className="text-right">MC</span>
        <span />
      </div>

      <ul>
        {myTrades
          ? myTrades.map((trade) => {
              const tone = trade.buy ? "text-up" : "text-down";
              const mc = supply !== null ? trade.price * supply : null;
              return (
                <li
                  key={trade.id}
                  className={`${TRADE_COLS} h-10 border-b border-white/[0.06] text-[14px] tabular-nums transition-colors hover:bg-white/[0.05]`}
                >
                  <span title={new Date(trade.at).toLocaleString("en-US")} className="text-white/60">
                    {age((now - trade.at) / 1000)}
                  </span>
                  <span className={`font-semibold ${tone}`}>{trade.buy ? "Buy" : "Sell"}</span>
                  <span className="truncate text-right text-white/80 max-md:hidden">
                    {trade.sol !== null ? solDigits(trade.sol) : "-"}
                  </span>
                  <span className={`truncate text-right font-semibold ${tone}`}>
                    {dollars(trade.usd)}
                  </span>
                  <span className="truncate text-right text-white/80 max-md:hidden">
                    {amount(trade.amount)}
                  </span>
                  <span className="truncate text-right text-white/75">
                    {mc !== null ? dollars(mc) : <Price of={trade.price} />}
                  </span>
                  <Look at={trade.tx} kind="tx" />
                </li>
              );
            })
          : BLANK.map((i) => (
              <li
                key={i}
                className={`${TRADE_COLS} h-10 border-b border-white/[0.06] text-[14px] text-white/25`}
              >
                <span>-</span>
                <span>-</span>
                <span className="text-right max-md:hidden">-</span>
                <span className="text-right">-</span>
                <span className="text-right max-md:hidden">-</span>
                <span className="text-right">-</span>
                <span />
              </li>
            ))}
      </ul>

      {myTrades && myTrades.length === 0 && (
        <p className="px-6 py-12 text-center text-[14px] text-white/55">
          No trades from this wallet on {ticker} yet.
        </p>
      )}
    </div>
  );
}

function TwoLine({
  top,
  bottom,
  tone = "text-white",
  bottomTone = "text-white/50",
  title,
}: {
  top: string;
  bottom: string;
  tone?: string;
  bottomTone?: string;
  title?: string;
}) {
  return (
    <span title={title} className="min-w-0 text-right leading-[1.25]">
      <span className={`block truncate font-semibold ${tone}`}>{top}</span>
      <span className={`block truncate text-[12px] ${bottomTone}`}>{bottom}</span>
    </span>
  );
}
