import type { Keypair } from "@solana/web3.js";
import { Said } from "../ask.ts";
import { type LaunchForm, SELF } from "../launchpad-form.ts";

export { OtherWallet } from "../carry.ts";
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

/** The address of the last coin, as long as it was not sent, and what its fees were to do. Our server may hold a wallet for it
 *  already, so the next try that wants the same goes on with it. */
let left: { key: Keypair; rule: string } | null = null;

/** Launches a coin. It says when the wallet is asked and when the coin is on its way, and is done once it is on the chain.
 *  What goes wrong is thrown as one plain sentence. */
export async function launch(form: LaunchForm, tell: (step: "signing" | "sending") => void): Promise<{ mint: string; signature: string }> {
  try {
    // The Solana library comes with the first launch, not with the page.
    const [{ Keypair, PublicKey }, { signsLarge, wallet }, { ANY_TEXT, keepFiles, walletFor }, { readTables }, { carryOut, prepare, priceNow }] = await Promise.all([
      import("@solana/web3.js"),
      import("../wallet.ts"),
      import("./files.ts"),
      import("./table.ts"),
      import("./make.ts"),
    ]);
    const { address, instant } = wallet.get();
    if (!address) throw new Said("Connect a wallet first.");
    const { fees, pair } = form;
    const rule = [pair, fees, form.burn].join(" ");
    const key = left?.rule === rule ? left.key : Keypair.generate();
    left = { key, rule };
    const mint = key.publicKey.toBase58();
    const burn = form.burn === SELF ? mint : form.burn;
    const paper = { user: new PublicKey(address), large: signsLarge(), adds: !instant, tables: await readTables(), price: priceNow() };
    const memo = fees === "creator" ? null : ["blood:pad", fees, ...(burn ? [burn] : [])].join(" ");
    const wish = { form, mint: key.publicKey, memo, paper };
    // What our server gets, it keeps for good. So it gets nothing before a launch of the same length has shown that this wallet
    // signs it and can pay for it. There the launcher stands in for the coin's wallet, and nothing of it is signed.
    await prepare({ ...wish, uri: ANY_TEXT, rest: address });
    const uri = await keepFiles(form);
    const rest = fees === "creator" ? address : await walletFor({ mint, pair, fees, burn });
    const ready = await prepare({ ...wish, uri, rest });
    if (wallet.get().address !== address) throw new Said("Another wallet was chosen in the meantime. Try again.");
    return await carryOut(ready, paper, key, (step) => {
      if (step === "sending") left = null;
      tell(step);
    });
  } catch (error) {
    if (error instanceof Said || error instanceof Unsure) throw error;
    console.error(error);
    throw new Said("Something went wrong. Try again.");
  }
}
