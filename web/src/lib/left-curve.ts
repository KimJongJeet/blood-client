import type { Market } from "./market.ts";

/** Whether a coin has left the curve that it was launched on. A full curve has been left, and so has one whose coin trades in a pool,
 *  also if nobody saw when that was. `place` is where it is traded most, null while that is not known. */
export function hasLeft(market: Pick<Market, "launchpad" | "bonded" | "curve"> | null, place: { curve: boolean } | null): boolean {
  if (!market) return false;
  if (market.bonded !== null) return true;
  if (market.launchpad === null || place?.curve) return false;
  return market.curve === null ? place !== null : market.curve >= 100;
}
