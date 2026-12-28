import { ask, Said } from "./ask";
import { trade } from "./curve";
import { TIP_MAX } from "./room";
import { type PoolSide, type PoolView, type Token, toNumber } from "./token";

// What a swap would bring: from the pools of this AMM, and from every other one through Jupiter. The better one wins.

const JUPITER = "https://lite-api.jup.ag/swap/v1";

/** The part of Jupiter's answer that is read here. All of it goes back to Jupiter when the swap is made. */
interface Answer {
  outAmount: string;
  otherAmountThreshold: string;
  priceImpactPct: string;
  routePlan: { swapInfo: { label: string }; percent: number }[];
}

export interface Quote {
  from: Token;
  to: Token;
  amount: bigint;
  out: bigint;
  /** The swap fails rather than pay less than this. */
  least: bigint;
  /** How much the swap itself moves the price, 0.01 is one percent. */
  impact: number;
  /** The pools on the way, in order. */
  way: string[];
  /** Set when a pool of this AMM pays the most. */
  pool: { view: PoolView; into: PoolSide; outOf: PoolSide } | null;
  jupiter: Answer | null;
}

const least = (out: bigint, slippage: number) => (out * BigInt(10_000 - slippage)) / 10_000n;

/** The best of this AMM's pools for a pair, or null if none of them can do it. */
export function fromPools(pools: PoolView[], from: Token, to: Token, amount: bigint, slippage: number): Quote | null {
  let best: Quote | null = null;
  for (const view of pools) {
    const [into, outOf] = view.a.mint === from.mint ? [view.a, view.b] : [view.b, view.a];
    if (into.mint !== from.mint || outOf.mint !== to.mint) continue;
    const [hasIn, hasOut] = [BigInt(into.has), BigInt(outOf.has)];
    const done = trade(amount, hasIn, hasOut, view.fee);
    if (!done || (best && done.out <= best.out)) continue;
    const before = Number(hasOut) / Number(hasIn);
    const paid = Number(done.out) / Number(amount - done.fee);
    best = { from, to, amount, out: done.out, least: least(done.out, slippage), impact: Math.max(1 - paid / before, 0), way: ["Blood pool"], pool: { view, into, outOf }, jupiter: null };
  }
  return best;
}

/** What one of a token costs in another one, as the deepest of this AMM's pools has it. Null without a pool. */
export function priceIn(pools: PoolView[], from: Token, to: Token): number | null {
  let [deepest, price]: [number, number | null] = [0, null];
  for (const { a, b } of pools) {
    const [into, outOf] = a.mint === from.mint ? [a, b] : [b, a];
    if (into.mint !== from.mint || outOf.mint !== to.mint) continue;
    const [paid, got] = [toNumber(into.has, into.decimals), toNumber(outOf.has, outOf.decimals)];
    if (paid > deepest && got > 0) [deepest, price] = [paid, got / paid];
  }
  return price;
}

async function fromJupiter(from: Token, to: Token, amount: bigint, slippage: number, signal: AbortSignal): Promise<Quote> {
  const asked = new URLSearchParams({ inputMint: from.mint, outputMint: to.mint, amount: String(amount), slippageBps: String(slippage), restrictIntermediateTokens: "true" });
  const answer = await ask<Answer>(`${JUPITER}/quote?${asked}`, { signal });
  const way = answer.routePlan.map(({ swapInfo, percent }) => (percent < 100 ? `${swapInfo.label} ${percent}%` : swapInfo.label));
  return {
    from,
    to,
    amount,
    out: BigInt(answer.outAmount),
    least: BigInt(answer.otherAmountThreshold),
    impact: Math.max(Number(answer.priceImpactPct) || 0, 0),
    way,
    pool: null,
    jupiter: answer,
  };
}

/** `slippage` is in hundredths of a percent. Throws a sentence when nobody can do the swap. */
export async function quote(pools: PoolView[], from: Token, to: Token, amount: bigint, slippage: number, signal: AbortSignal): Promise<Quote> {
  const ours = fromPools(pools, from, to, amount, slippage);
  try {
    const theirs = await fromJupiter(from, to, amount, slippage, signal);
    return ours && ours.out >= theirs.out ? ours : theirs;
  } catch (error) {
    if (signal.aborted) throw error;
    if (ours) return ours;
    const text = error instanceof Error ? error.message : "";
    throw new Said(/rout|tradable|liquidity/i.test(text) ? `Nobody trades ${from.symbol} for ${to.symbol} in this size.` : "There is no price right now. Try again.");
  }
}

/** Jupiter's transaction for a quote, ready to be signed, in base64. */
export async function jupiterSwap(answer: Answer, user: string): Promise<string> {
  const { swapTransaction } = await ask<{ swapTransaction: string }>(`${JUPITER}/swap`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      quoteResponse: answer,
      userPublicKey: user,
      wrapAndUnwrapSol: true,
      // Jupiter measures the swap. What a wallet adds is not in that: see room.ts.
      dynamicComputeUnitLimit: true,
      prioritizationFeeLamports: { priorityLevelWithMaxLamports: { maxLamports: TIP_MAX, priorityLevel: "high" } },
    }),
  });
  return swapTransaction;
}
