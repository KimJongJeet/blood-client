import { ask } from "./ask.ts";
import type { Quote } from "./quote.ts";
import { type Token, toNumber } from "./token.ts";

// Whether a swap has the price of the market. A pool that nobody looks after can be far off it, in either direction.

/** From here on somebody should hear of it. Below it is noise: two prices are never of the same second. */
export const OFF = 0.02;
/** No minute explains this much. */
const FAR = 0.1;

type Deal = Pick<Quote, "from" | "to" | "pays" | "out" | "impact" | "fee">;

/**
 * How much less a swap gives than the market would, by what its two tokens cost in dollars: 0.3 is 30 percent, and below
 * zero it gives more. What it loses by its own size and to the fees is said elsewhere, and is not in here. Null without
 * one of the two prices.
 */
export function offMarket({ from, to, pays, out, impact, fee }: Deal, payPrice: number | null, getPrice: number | null): number | null {
  const paid = toNumber(pays, from.decimals) * (payPrice ?? 0);
  if (!paid || !getPrice) return null;
  const share = (toNumber(out, to.decimals) * getPrice) / paid;
  return share > 1 ? 1 - share : Math.max(1 - share / ((1 - impact) * (1 - fee)), 0);
}

/** The same with the prices of this moment. Those on the page may be a minute old, and a coin goes far in one. The number
 *  behind the address makes the site look again, but not for every visitor by himself. */
export async function offNow(deal: Deal, known: number, signal: AbortSignal): Promise<number | null> {
  const now = Math.floor(Date.now() / 10_000);
  const cost = ({ mint }: Token) => ask<{ token: Token }>(`/api/tokens/${mint}?${now}`, { signal }).then(({ token }) => token.price);
  try {
    const [pay, get] = await Promise.all([cost(deal.from), cost(deal.to)]);
    return offMarket(deal, pay, get);
  } catch {
    return Math.abs(known) < FAR ? null : known;
  }
}
