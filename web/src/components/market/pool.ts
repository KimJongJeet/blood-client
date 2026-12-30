import type { Pools } from "@/lib/more-read";

/** Where a coin is traded most: the pool, or the account of its curve, the exchange it belongs to, and the symbol of what
 *  the coin is paired with there. */
export type Place = { pool: string; curve: boolean; dex: string; symbol: string };

/** The names that our engine gives to the curves of the launchpads. */
const CURVE = /curve|\bdbc\b|launchlab/i;

/** The deepest pool of a coin. */
export function placeOf(pools: Pools | null): Place | null {
  const first = pools?.pools[0];
  return first ? { pool: first.address, curve: CURVE.test(first.dex), dex: first.dex, symbol: first.against } : null;
}
