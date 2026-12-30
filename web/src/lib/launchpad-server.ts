import "server-only";
import type { Launched } from "./launchpad-read";

/** All coins that came out of our launchpad. */
export async function ourCoins(): Promise<Launched[]> {
  return [];
}
