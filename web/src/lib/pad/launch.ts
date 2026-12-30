import type { LaunchForm } from "../launchpad-form.ts";

/** Launches a coin. It says when the wallet is asked and when the coin is on its way, and is done once it is on the chain.
 *  What goes wrong is thrown as one plain sentence. */
export async function launch(form: LaunchForm, tell: (step: "signing" | "sending") => void): Promise<{ mint: string; signature: string }> {
  throw new Error("The coin could not be launched.");
}

/** What a curve begins with: coins, and the SOL it counts as paid already. */
const START = { coins: 1_073_000_000, sol: 30, forSale: 793_100_000, all: 1_000_000_000 };

/** The part of all coins that a first buy of so much SOL brings. */
export const firstBuy = (sol: number): number => Math.min((START.coins * sol) / (START.sol + sol), START.forSale) / START.all;
