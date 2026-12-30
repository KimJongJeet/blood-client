import type { LaunchForm } from "../launchpad-form.ts";

/** Launches a coin. It says when the wallet is asked and when the coin is on its way, and is done once it is on the chain.
 *  What goes wrong is thrown as one plain sentence. */
export async function launch(form: LaunchForm, tell: (step: "signing" | "sending") => void): Promise<{ mint: string; signature: string }> {
  throw new Error("The coin could not be launched.");
}

/** Nobody knows whether the coin came out. It must not be launched again before somebody has looked. */
export class Unsure extends Error {
  constructor(readonly mint: string, readonly signature: string) {
    super("Nobody can say yet whether your coin is there. Look at it before you try again.");
  }
}

/** What a curve begins with: coins, and the SOL it counts as paid already. */
const START = { coins: 1_073_000_000, sol: 30, forSale: 793_100_000, all: 1_000_000_000 };

/** The part of all coins that a first buy of so much SOL brings, for a coin that is paired with `pair`. */
export const firstBuy = (sol: number, pair: string): number => Math.min((START.coins * sol) / (START.sol + sol), START.forSale) / START.all;
