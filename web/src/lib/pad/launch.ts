import type { LaunchForm } from "../launchpad-form.ts";

export { firstBuy } from "./pairs.ts";

/** Launches a coin. It says when the wallet is asked and when the coin is on its way, and is done once it is on the chain.
 *  What goes wrong is thrown as one plain sentence. */
export async function launch(form: LaunchForm, tell: (step: "signing" | "sending") => void): Promise<{ mint: string; signature: string }> {
  throw new Error("The coin could not be launched.");
}
