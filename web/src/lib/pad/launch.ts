import { Said } from "../ask.ts";
import { type LaunchForm, SELF } from "../launchpad-form.ts";

export { firstBuy } from "./pairs.ts";

/** The coin may be out, or it is, and something else about it is not as it should be. It must not be launched a second time before
 *  somebody has looked at it. */
export class Unsure extends Error {
  mint: string;
  signature: string;
  constructor(mint: string, signature: string, why = "Nobody can say yet whether your coin is there. Look at it before you try again.") {
    super(why);
    this.mint = mint;
    this.signature = signature;
  }
}

/** The active wallet does not sign transactions as long as this launch needs, and there is no way in shorter ones. The site's own
 *  wallet does: `openWalletDialog("instant")` leads there. */
export class OtherWallet extends Said {
  constructor(name: string) {
    super(`${name} cannot sign this one yet. Use the Blood Instant Wallet.`);
  }
}

/** Launches a coin. It says when the wallet is asked and when the coin is on its way, and is done once it is on the chain.
 *  What goes wrong is thrown as one plain sentence. */
export async function launch(form: LaunchForm, tell: (step: "signing" | "sending") => void): Promise<{ mint: string; signature: string }> {
  try {
    // The Solana library comes with the first launch, not with the page.
    const [{ Keypair, PublicKey }, { signsLarge, wallet }, { keepFiles, walletFor }, { readTables }, { carryOut, prepare, priceNow }] = await Promise.all([
      import("@solana/web3.js"),
      import("../wallet.ts"),
      import("./files.ts"),
      import("./table.ts"),
      import("./make.ts"),
    ]);
    const { address, instant } = wallet.get();
    if (!address) throw new Said("Connect a wallet first.");
    const key = Keypair.generate();
    const mint = key.publicKey.toBase58();
    const { fees, pair } = form;
    const burn = form.burn === SELF ? mint : form.burn;
    const [uri, rest, tables] = await Promise.all([keepFiles(form), fees === "creator" ? address : walletFor({ mint, pair, fees, burn }), readTables()]);
    const paper = { user: new PublicKey(address), large: signsLarge(), adds: !instant, tables, price: priceNow() };
    const memo = fees === "creator" ? null : ["blood:pad", fees, ...(burn ? [burn] : [])].join(" ");
    const ready = await prepare({ form, mint: key.publicKey, uri, rest, memo, paper });
    if (wallet.get().address !== address) throw new Said("Another wallet was chosen in the meantime. Try again.");
    return await carryOut(ready, paper, key, tell);
  } catch (error) {
    if (error instanceof Said || error instanceof Unsure) throw error;
    console.error(error);
    throw new Said("Something went wrong. Try again.");
  }
}
