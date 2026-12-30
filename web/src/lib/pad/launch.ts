import type { LaunchForm } from "../launchpad-form.ts";

export { firstBuy } from "./pairs.ts";

/** Nobody knows whether the coin came out. It must not be launched again before somebody has looked. */
export class Unsure extends Error {
  constructor(readonly mint: string, readonly signature: string) {
    super("Nobody can say yet whether your coin is there. Look at it before you try again.");
  }
}

/** Launches a coin. It says when the wallet is asked and when the coin is on its way, and is done once it is on the chain.
 *  What goes wrong is thrown as one plain sentence. */
export async function launch(form: LaunchForm, tell: (step: "signing" | "sending") => void): Promise<{ mint: string; signature: string }> {
  throw new Error("The coin could not be launched.");
}
