"use client";

import { Wallet } from "@phosphor-icons/react";
import type { ReactNode } from "react";
import { plain, short } from "@/lib/format";
import type { Market } from "@/lib/market";
import { age, amount, dollars, percent } from "@/lib/money";
import type { WalletPosition } from "@/lib/position";
import type { Trade } from "@/lib/trades";
import { Button } from "../Button";
import { SolMark } from "../icons/BrandIcons";
import { Face } from "../Picture";
import { Look, Price, Quiet, useNow } from "./parts";
import { WalletTrigger } from "./WalletHoverCard";

const POSITION_COLS =
  "grid min-w-[660px] items-center gap-x-2.5 px-3 sm:px-4 grid-cols-[minmax(108px,1.2fr)_minmax(76px,0.9fr)_minmax(76px,0.9fr)_minmax(88px,1fr)_minmax(86px,0.95fr)_minmax(86px,1fr)_144px]";

const TRADE_COLS =
  "grid items-center gap-x-2 px-3 sm:gap-x-3 sm:px-4 grid-cols-[40px_42px_minmax(0,1fr)_minmax(0,1fr)_30px] md:grid-cols-[44px_46px_minmax(0,0.9fr)_minmax(0,0.9fr)_minmax(0,1fr)_minmax(0,1fr)_30px]";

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

function signedDollars(n: number | null): string {
  if (n === null) return "-";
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
      <div className="grid min-h-0 flex-1 basis-0 place-items-center overflow-y-auto px-5 py-6 text-center [scrollbar-width:thin]">
        <div className="flex max-w-[480px] flex-col items-center">
          <div className="flex items-center justify-center gap-2">
            <Wallet size={22} weight="bold" aria-hidden className="shrink-0 text-accent" />
            <h3 className="text-[14.5px] font-semibold text-bone">Track your live position</h3>
          </div>
          <p className="mt-1.5 text-[12.5px] leading-snug text-white/60">
            Connect a wallet for live cost basis, avg buy MC, PnL, and one-click sells.
          </p>
          <Button look="quiet" onClick={onConnect} icon={Wallet} className="mt-3.5 !h-9 !px-4 !text-[13.5px]">
            Connect wallet
          </Button>
        </div>
      </div>
    );
  }

  const hasHolding = position.holdingTokens > 0;
  const hasTrades = Boolean(myTrades && myTrades.length > 0);
  const hasCostBasis = position.boughtUsd > 0;
  /** Null if nothing was bought, and while nobody knows what the rest is worth. */
  const pnl = hasCostBasis ? position.totalPnlUsd : null;
  const flatPnl = pnl !== null && Math.abs(pnl) < 0.005;
  const pnlTone = pnl === null
    ? "text-white/40"
    : flatPnl
      ? "text-white/65"
      : pnl > 0
        ? "text-up"
        : "text-down";

  const realizedTone =
    Math.abs(position.realizedUsd) < 0.005
      ? "text-white/60"
      : position.realizedUsd > 0
        ? "text-up"
        : "text-down";
  const unrealizedTone =
    position.unrealizedUsd === null || Math.abs(position.unrealizedUsd) < 0.005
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
    position.holdingSol !== null ? (
      <SolFigure value={solDigits(position.holdingSol)} muted={position.holdingTokens <= 0} />
    ) : position.holdingUsd !== 0 ? (
      dollars(position.holdingUsd)
    ) : (
      <SolFigure value="0" muted />
    );

  const pnlTop = pnl === null ? (
    "-"
  ) : position.totalPnlSol !== null ? (
    <SolFigure value={solDigits(position.totalPnlSol, true)} />
  ) : (
    signedDollars(pnl)
  );

  const pnlSub = flatPnl ? "0%" : percent(position.pnlPct);

  return (
    <div className="relative flex min-h-0 flex-1 basis-0 flex-col overflow-y-auto [scrollbar-width:thin]">
      {/* Bare wallet & PnL breakdown strip */}
      <div className="flex min-h-[30px] shrink-0 flex-wrap items-center justify-between gap-x-4 gap-y-1 border-b border-white/10 bg-white/[0.02] px-3 py-1 text-[12px] tabular-nums text-white/60 sm:px-4">
        <div className="flex items-center gap-1.5">
          <span className="text-white/50">Wallet</span>
          {walletAddress ? (
            <WalletTrigger address={walletAddress} className="inline-flex items-center gap-1">
              <span className="font-mono text-[12px] text-white/85">{short(walletAddress, 4)}</span>
            </WalletTrigger>
          ) : (
            <span className="font-mono text-[12px] text-white/45">-</span>
          )}
          {walletAddress && (
            <span className="inline-flex [&_a]:size-6 [&_a]:rounded-[6px]">
              <Look at={walletAddress} />
            </span>
          )}
        </div>

        {hasCostBasis && (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[12px]">
            <span>
              Realized{" "}
              <span className={`font-semibold ${realizedTone}`}>
                {signedDollars(position.realizedUsd)}
              </span>
            </span>
            {hasHolding && (
              <>
                <span aria-hidden className="text-white/25">
                  ·
                </span>
                <span>
                  Unrealized{" "}
                  <span className={`font-semibold ${unrealizedTone}`}>
                    {signedDollars(position.unrealizedUsd)}
                  </span>
                </span>
              </>
            )}
          </div>
        )}
      </div>

      {/* Active position summary table — only shown when the wallet holds this coin */}
      {hasHolding && (
        <div className="shrink-0 overflow-x-auto border-b border-white/10 [scrollbar-width:thin]">
          <div
            className={`${POSITION_COLS} h-8 border-b border-white/10 bg-[#161618] text-[12px] font-medium text-white/55`}
          >
            <span>Token</span>
            <span className="text-right">Bought</span>
            <span className="text-right">Sold</span>
            <span className="text-right">Remaining</span>
            <span className="text-right">Avg Buy MC</span>
            <span className="text-right">PnL</span>
            <span className="text-right">Actions</span>
          </div>

          <div className={`${POSITION_COLS} h-[52px] bg-panel text-[13px] tabular-nums`}>
            {/* Token */}
            <span className="flex min-w-0 items-center gap-2">
              <Face mint={mint} className="size-7 rounded-[7px]" />
              <span className="min-w-0 leading-[1.2]">
                <span className="block truncate font-semibold text-bone">{ticker}</span>
                <span className="block truncate text-[12px] text-white/50">
                  {supplyShare !== null
                    ? `${supplyShare < 0.01 ? "<0.01%" : percent(supplyShare, false)} supply`
                    : position.tradeCount > 0
                      ? `${position.tradeCount} ${position.tradeCount === 1 ? "fill" : "fills"}`
                      : "Holding"}
                </span>
              </span>
            </span>

            {/* Bought */}
            <TwoLine
              top={<SolFigure value={solDigits(position.boughtSol)} muted={position.boughtUsd <= 0} />}
              bottom={dollars(position.boughtUsd)}
              tone={position.boughtUsd > 0 ? "text-bone" : "text-white/40"}
              title={`Bought ${solDigits(position.boughtSol)} SOL (${dollars(position.boughtUsd)})`}
            />

            {/* Sold */}
            <TwoLine
              top={<SolFigure value={solDigits(position.soldSol)} muted={position.soldUsd <= 0} />}
              bottom={dollars(position.soldUsd)}
              tone={position.soldUsd > 0 ? "text-bone" : "text-white/40"}
              title={`Sold ${solDigits(position.soldSol)} SOL (${dollars(position.soldUsd)})`}
            />

            {/* Remaining */}
            <TwoLine
              top={remainingTop}
              bottom={`${amount(position.holdingTokens)} ${ticker}`}
              tone="text-bone"
              title={`${amount(position.holdingTokens)} ${ticker} (${dollars(position.holdingUsd)})`}
            />

            {/* Avg Buy MC */}
            <span className="min-w-0 text-right leading-[1.2]">
              <span
                className={`block truncate font-semibold ${
                  position.avgBuyCap !== null ? "text-bone" : "text-white/40"
                }`}
              >
                <Quiet>{dollars(position.avgBuyCap)}</Quiet>
              </span>
              <span className="mt-0.5 block truncate text-[12px] text-white/50">
                {position.avgBuyPrice !== null ? <Price of={position.avgBuyPrice} /> : "-"}
              </span>
            </span>

            {/* PnL */}
            <TwoLine
              top={pnlTop}
              bottom={pnlSub}
              tone={pnlTone}
              bottomTone={pnl !== null ? pnlTone : "text-white/35"}
              title={
                hasCostBasis
                  ? `Total ${signedDollars(pnl)} · Realized ${signedDollars(position.realizedUsd)} · Unrealized ${signedDollars(position.unrealizedUsd)}`
                  : "No buy trades recorded for cost basis"
              }
            />

            {/* Quick-sell interactive actions */}
            <span className="flex items-center justify-end gap-1.5">
              <button
                type="button"
                onClick={() => onQuickSell(50)}
                className="h-7 rounded-[7px] border border-white/15 bg-white/[0.04] px-2.5 text-[12px] font-semibold text-white/85 transition-colors hover:border-down/70 hover:bg-down/15 hover:text-white"
              >
                Sell 50%
              </button>
              <button
                type="button"
                onClick={() => onQuickSell(100)}
                className="h-7 rounded-[7px] border border-down/50 bg-down/15 px-2.5 text-[12px] font-semibold text-down transition-colors hover:border-down hover:bg-down hover:text-white"
              >
                Sell 100%
              </button>
            </span>
          </div>
        </div>
      )}

      {!hasHolding && !hasTrades ? (
        <div className="grid min-h-0 flex-1 place-items-center px-5 py-8 text-center">
          <p className="text-[13px] text-white/55">No open position in {ticker}.</p>
        </div>
      ) : (
        <>
          {/* Wallet trade history on this coin */}
          <div className="flex shrink-0 items-center justify-between gap-3 border-b border-white/[0.08] bg-white/[0.02] px-3 py-1.5 text-[12px] sm:px-4">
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
            className={`${TRADE_COLS} sticky top-0 z-10 h-8 shrink-0 border-b border-white/10 bg-[#161618] text-[12px] font-medium text-white/55`}
          >
            <span>Age</span>
            <span>Side</span>
            <span className="inline-flex items-center justify-end gap-1 max-md:hidden">
              <SolMark size={11} className="inline-block shrink-0" />
              SOL
            </span>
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
                      className={`${TRADE_COLS} h-[32px] border-b border-white/[0.06] text-[13px] tabular-nums transition-colors hover:bg-white/[0.05]`}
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
                      <span className="flex justify-end [&_a]:size-7 [&_a]:rounded-[6px]">
                        <Look at={trade.tx} kind="tx" />
                      </span>
                    </li>
                  );
                })
              : BLANK.map((i) => (
                  <li
                    key={i}
                    className={`${TRADE_COLS} h-[32px] border-b border-white/[0.06] text-[13px] text-white/25`}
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
            <p className="px-5 py-6 text-center text-[13px] text-white/55">
              No trades from this wallet on {ticker} yet.
            </p>
          )}
        </>
      )}
    </div>
  );
}

function SolFigure({ value, muted = false }: { value: string; muted?: boolean }) {
  return (
    <span className="inline-flex max-w-full items-center justify-end gap-1">
      <span className={muted ? "inline-flex opacity-45" : "inline-flex"}>
        <SolMark size={11} className="inline-block shrink-0" />
      </span>
      <span className="truncate">{value}</span>
      <span className="sr-only"> SOL</span>
    </span>
  );
}

function TwoLine({
  top,
  bottom,
  tone = "text-bone",
  bottomTone = "text-white/50",
  title,
}: {
  top: ReactNode;
  bottom: string;
  tone?: string;
  bottomTone?: string;
  title?: string;
}) {
  return (
    <span title={title} className="min-w-0 text-right leading-[1.2]">
      <span className={`flex min-w-0 items-center justify-end truncate font-semibold ${tone}`}>
        {top}
      </span>
      <span className={`mt-0.5 block truncate text-[12px] ${bottomTone}`}>{bottom}</span>
    </span>
  );
}
