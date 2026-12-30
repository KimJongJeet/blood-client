import type { Trade } from "./trades.ts";
import type { Trader } from "./traders.ts";

export interface WalletPosition {
  boughtSol: number;
  boughtUsd: number;
  boughtTokens: number;
  avgBuyPrice: number | null; // USD per token
  avgBuyCap: number | null; // USD market cap
  soldSol: number;
  soldUsd: number;
  soldTokens: number;
  avgSellPrice: number | null; // USD per token
  holdingTokens: number;
  /** Null, like every figure that is reckoned with it, while nobody knows the price of what is held. */
  holdingUsd: number | null;
  holdingSol: number | null;
  realizedUsd: number;
  unrealizedUsd: number | null;
  totalPnlUsd: number | null;
  totalPnlSol: number | null;
  pnlPct: number | null;
  tradeCount: number;
  hasPosition: boolean;
}

export interface HoldersBenchmarks {
  avgBuyPrice: number | null; // USD per token (weighted across top active holders/traders)
  avgSellPrice: number | null; // USD per token
}

const BENCHMARK_LIMIT = 15;

function positiveOrNull(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

function nonNegativeFinite(value: number | null | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

/**
 * Computes a wallet's cost basis, holdings, and realized/unrealized PnL for a single token
 * using the average-cost method. Never fabricates PnL for zero-buy transferred-in balances.
 */
export function computeWalletPosition(input: {
  trades: Trade[] | null;
  holdingTokens: number;
  priceUsd: number | null;
  solUsd: number | null;
  supply: number | null;
}): WalletPosition {
  const trades = input.trades ?? [];
  const priceUsd = positiveOrNull(input.priceUsd);
  const solUsd = positiveOrNull(input.solUsd);
  const supply = positiveOrNull(input.supply);
  const safeHolding = nonNegativeFinite(input.holdingTokens);

  let boughtSol = 0;
  let boughtUsd = 0;
  let boughtTokens = 0;
  let soldSol = 0;
  let soldUsd = 0;
  let soldTokens = 0;

  for (const trade of trades) {
    const usd = nonNegativeFinite(trade.usd);
    const tokens = nonNegativeFinite(trade.amount);
    const sol =
      trade.sol !== null && trade.sol !== undefined && Number.isFinite(trade.sol) && trade.sol >= 0
        ? trade.sol
        : solUsd !== null
          ? usd / solUsd
          : 0;

    if (trade.buy) {
      boughtUsd += usd;
      boughtSol += sol;
      boughtTokens += tokens;
    } else {
      soldUsd += usd;
      soldSol += sol;
      soldTokens += tokens;
    }
  }

  const avgBuyPrice = boughtTokens > 0 ? boughtUsd / boughtTokens : null;
  const avgBuyCap = avgBuyPrice !== null && supply !== null ? avgBuyPrice * supply : null;
  const avgSellPrice = soldTokens > 0 ? soldUsd / soldTokens : null;

  const holdingUsd = priceUsd !== null ? safeHolding * priceUsd : safeHolding > 0 ? null : 0;
  const holdingSol = solUsd !== null && holdingUsd !== null ? holdingUsd / solUsd : null;

  const realizedUsd =
    soldTokens > 0 && avgBuyPrice !== null ? soldUsd - soldTokens * avgBuyPrice : 0;

  const unrealizedUsd =
    safeHolding > 0 && avgBuyPrice !== null
      ? priceUsd !== null
        ? safeHolding * (priceUsd - avgBuyPrice)
        : null
      : 0;

  const totalPnlUsd = boughtUsd > 0 ? (holdingUsd === null ? null : soldUsd + holdingUsd - boughtUsd) : 0;
  const pnlPct = boughtUsd > 0 && totalPnlUsd !== null ? (totalPnlUsd / boughtUsd) * 100 : null;
  const totalPnlSol = solUsd !== null && totalPnlUsd !== null ? totalPnlUsd / solUsd : null;

  const tradeCount = trades.length;
  const hasPosition = safeHolding > 0 || tradeCount > 0;

  return {
    boughtSol,
    boughtUsd,
    boughtTokens,
    avgBuyPrice,
    avgBuyCap,
    soldSol,
    soldUsd,
    soldTokens,
    avgSellPrice,
    holdingTokens: safeHolding,
    holdingUsd,
    holdingSol,
    realizedUsd,
    unrealizedUsd,
    totalPnlUsd,
    totalPnlSol,
    pnlPct,
    tradeCount,
    hasPosition,
  };
}

/**
 * Computes coin-weighted average entry and exit prices across the top 15 active traders.
 * Prefers traders still holding tokens and falls back to all active traders if none hold.
 */
export function computeHoldersBenchmarks(traders: Trader[] | null): HoldersBenchmarks {
  if (!traders || traders.length === 0) {
    return { avgBuyPrice: null, avgSellPrice: null };
  }

  const active = traders.filter(
    (trader) =>
      (Number.isFinite(trader.bought) &&
        trader.bought > 0 &&
        Number.isFinite(trader.boughtCoins) &&
        trader.boughtCoins > 0) ||
      (Number.isFinite(trader.sold) &&
        trader.sold > 0 &&
        Number.isFinite(trader.soldCoins) &&
        trader.soldCoins > 0),
  );
  if (active.length === 0) {
    return { avgBuyPrice: null, avgSellPrice: null };
  }

  const holding = active.filter((trader) => Number.isFinite(trader.holds) && trader.holds > 0);
  const sample = (holding.length > 0 ? holding : active).slice(0, BENCHMARK_LIMIT);

  let boughtUsdSum = 0;
  let boughtCoinsSum = 0;
  let soldUsdSum = 0;
  let soldCoinsSum = 0;

  for (const trader of sample) {
    if (
      Number.isFinite(trader.bought) &&
      trader.bought > 0 &&
      Number.isFinite(trader.boughtCoins) &&
      trader.boughtCoins > 0
    ) {
      boughtUsdSum += trader.bought;
      boughtCoinsSum += trader.boughtCoins;
    }
    if (
      Number.isFinite(trader.sold) &&
      trader.sold > 0 &&
      Number.isFinite(trader.soldCoins) &&
      trader.soldCoins > 0
    ) {
      soldUsdSum += trader.sold;
      soldCoinsSum += trader.soldCoins;
    }
  }

  return {
    avgBuyPrice: boughtCoinsSum > 0 ? boughtUsdSum / boughtCoinsSum : null,
    avgSellPrice: soldCoinsSum > 0 ? soldUsdSum / soldCoinsSum : null,
  };
}
