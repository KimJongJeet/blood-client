import { type Keypair, PublicKey } from "@solana/web3.js";
import { accountOf, TOKEN_2022 } from "../amm.ts";
import { ask, Said, sleep, Unsaid } from "../ask.ts";
import { base58 } from "../base58.ts";
import { callRpcOverWs } from "../blood-socket.ts";
import { buildSwapOrders, deliver, OtherWallet, resolveFastBlockhash, unsigned } from "../carry.ts";
import { type Journey, Untold } from "../journey.ts";
import type { LaunchForm } from "../launchpad-form.ts";
import { resolveLivePriorityFeeMicroLamports } from "../priority-fee.ts";
import type { PumpCoin } from "../pump.ts";
import { buyThrough, rungsOf, wayTo } from "../pump-way.ts";
import { BRIDGE_SOL, BRIDGE_USDC, quote } from "../quote.ts";
import { SOL_MINT, type Token, USDC_MINT } from "../token.ts";
import { signWritten, walletName } from "../wallet.ts";
import { why } from "../why.ts";
import { type FirstBuy, type Launch, type Paper, put, ROOM, UNITS, writeDown } from "./build.ts";
import { Unsure } from "./launch.ts";
import { close, open } from "./message.ts";
import { askPair } from "./pairs.ts";

// A launch from the form to the chain. It is put together, tried out in our own engine, signed with one question to the
// wallet, and followed until it is there.

/** How many hundredths of a percent fewer coins may come than the trial brought: next to the coin only the price of the pair can
 *  move, on its own others may have bought in between. */
const SLIPS = { beside: 500, alone: 1_500 };
/** The trial takes whatever comes. */
const ANY = { beside: 10_000, alone: 10_000 };
/** The same for the swap that a first buy may need in front. What it brings on top stays in the wallet. */
const SWAP_SLIP = 300;
const [PRICE_MS, TRIAL_MS] = [10_000, 15_000];

/** What a first buy of so much SOL can be, the best first. It goes straight up to the coin if its way ends in SOL. If it does not,
 *  or if that is too long for a wallet, SOL first buys the token that does stand at the end, or the pair itself. */
async function* plansFor(coin: PumpCoin, spend: bigint, user: string, long: boolean): AsyncGenerator<FirstBuy> {
  const direct = wayTo(coin, SOL_MINT);
  const straight = direct && buyThrough(direct, spend);
  if (straight) yield { way: direct, amount: spend, out: straight.out, slips: ANY, swaps: [] };
  const last = rungsOf(coin).at(-1)!;
  let unsaid: Unsaid | null = null;
  for (const money of new Set([last.quote.mint, coin.quote.mint])) {
    const way = money === SOL_MINT ? null : wayTo(coin, money);
    if (!way) continue;
    try {
      const token = money === USDC_MINT ? BRIDGE_USDC : (await ask<{ token: Token }>(`/api/tokens/${money}`)).token;
      const swap = await quote([], BRIDGE_SOL, token, spend, SWAP_SLIP, AbortSignal.timeout(PRICE_MS), long);
      const fill = buyThrough(way, swap.least);
      if (fill) yield { way, amount: swap.least, out: fill.out, slips: ANY, swaps: (await buildSwapOrders(user, swap, { long })).map(({ instructions }) => instructions) };
    } catch (error) {
      // Nobody sells this one for SOL, or nobody can say so right now.
      if (!(error instanceof Said)) throw error;
      if (error instanceof Unsaid) unsaid = error;
    }
  }
  if (unsaid) throw unsaid;
}

interface Trial {
  err: unknown;
  logs: string[];
  units: number;
  /** What the wallet has of the coin afterwards. */
  got: bigint;
}

interface Ran {
  err: unknown;
  logs: string[] | null;
  unitsConsumed?: number;
}
type After = ({ data: [string, string] } | null)[] | null;

function readTrial({ err, logs, unitsConsumed }: Ran, after: After | undefined): Trial {
  const data = Buffer.from(after?.[0]?.data[0] ?? "", "base64");
  return { err, logs: logs ?? [], units: unitsConsumed ?? UNITS, got: data.length < 72 ? 0n : new DataView(data.buffer, data.byteOffset).getBigUint64(64, true) };
}

/** Runs the transactions one after the other in our own engine, as the chain would right now. Null if it cannot say. */
async function tryOut(drafts: Uint8Array[], mine: PublicKey): Promise<Trial[] | null> {
  const texts = drafts.map((bytes) => Buffer.from(bytes).toString("base64"));
  const accounts = { encoding: "base64", addresses: [mine.toBase58()] };
  try {
    if (texts.length === 1) {
      const options = { encoding: "base64", sigVerify: false, replaceRecentBlockhash: true, commitment: "processed", accounts };
      const { result } = await callRpcOverWs<{ value: Ran & { accounts: After } }>("simulateTransaction", [texts[0], options], TRIAL_MS);
      return result ? [readTrial(result.value, result.value.accounts)] : null;
    }
    const options = { skipSigVerify: true, replaceRecentBlockhash: true, transactionEncoding: "base64", preExecutionAccountsConfigs: texts.map(() => null), postExecutionAccountsConfigs: texts.map(() => accounts) };
    const { result } = await callRpcOverWs<{ value: { transactionResults: (Ran & { postExecutionAccounts?: After })[] } }>("simulateBundle", [{ encodedTransactions: texts }, options], TRIAL_MS);
    const ran = result?.value.transactionResults.map((one) => readTrial(one, one.postExecutionAccounts)) ?? [];
    // Whoever stops before the end without saying why has not tried the rest.
    return ran.length === texts.length || ran.some(({ err }) => err) ? ran : null;
  } catch {
    return null;
  }
}

/** All that is known about a launch before it is put together. */
export interface Wish {
  form: LaunchForm;
  mint: PublicKey;
  /** The address of the coin's text, and who gets what is not ours of its fees. */
  uri: string;
  rest: string;
  /** Said beside the coin about its fees. */
  memo: string | null;
  paper: Paper;
}

export interface Ready extends Launch {
  /** What each transaction may use. */
  units: number[];
  /** How the trial went, if there was one. */
  trial: Trial[] | null;
}

/** Puts the launch together and tries it out. What the chain would refuse is thrown as a sentence, before the wallet opens. */
export async function prepare({ form, mint, uri, rest, memo, paper }: Wish): Promise<Ready> {
  const { name, symbol, pair, sol } = form;
  const [user, spend] = [paper.user, BigInt(Math.round(sol * 1e9))];
  for (let again = false; ; again = true) {
    const { born } = await askPair(pair);
    const coin = { mint, user, name, symbol, uri, born, rest: new PublicKey(rest) };
    let [first, draft]: [FirstBuy | null, Launch | null] = [null, null];
    if (spend > 0n) {
      try {
        for await (first of plansFor({ ...born.coin, mint: mint.toBase58() }, spend, user.toBase58(), paper.large)) if ((draft = await put(paper, coin, first, memo))) break;
      } catch (error) {
        // One that is there and does not fit stays the reason, whatever became of the others.
        if (!first) throw error;
      }
      if (!first) throw new Said("Nobody sells this pair for SOL right now. Leave the first buy empty, or take another pair.");
    } else draft = await put(paper, coin, null, memo);
    if (!draft) throw new OtherWallet(walletName());
    const trial = await tryOut(draft.steps.map((steps) => writeDown(paper, steps)!), accountOf(user, { mint, program: TOKEN_2022 }));
    const at = trial?.findIndex(({ err }) => err) ?? -1;
    if (trial && at >= 0) {
      // Prices move. With those of now it may well go through.
      if (!again) {
        await sleep(1_500);
        continue;
      }
      throw new Said(why(trial[at], draft.steps[at].map(({ programId }) => programId.toBase58())));
    }
    const got = trial?.at(-1)?.got || first?.out;
    const whole = first && got ? (await put(paper, coin, { ...first, out: got, slips: SLIPS }, memo))! : draft;
    return { ...whole, units: whole.steps.map((_, i) => (trial?.[i] ? Math.min(trial[i].units + ROOM, UNITS) : UNITS)), trial };
  }
}

/** Has the wallet sign all of it at once, and brings it to the chain, each transaction as soon as the one before is in a block. */
export async function carryOut(ready: Ready, paper: Paper, key: Keypair, tell: (step: "signing" | "sending") => void): Promise<{ mint: string; signature: string }> {
  const mint = key.publicKey.toBase58();
  const { blockhash } = await resolveFastBlockhash();
  tell("signing");
  const signed = await signWritten(ready.steps.map((steps, i) => writeDown(paper, steps, ready.units[i], blockhash)!)).catch((error) => {
    throw unsigned(error);
  });
  // The wallet signs first, because it may add checks of its own. The coin's own key signs what it hands back.
  const born = open(signed[ready.coin]);
  born.sign([key]);
  signed[ready.coin] = close(born);
  const signatures = signed.map((bytes) => base58(open(bytes).signatures[0]));
  tell("sending");

  const ends: Promise<Journey>[] = [];
  for (const [i, bytes] of signed.entries()) {
    const went = await new Promise<boolean>((resolve) => {
      const end = deliver(bytes, signatures[i], ({ slot }) => slot !== undefined && resolve(true));
      ends.push(end);
      end.then(() => resolve(true), () => resolve(false));
    });
    if (!went) break;
  }
  const said = await Promise.allSettled(ends);
  /** Why one of them did not go through. Null if it did. */
  const lost = (i: number): unknown => (said[i]?.status === "fulfilled" ? null : said[i]?.reason ?? new Said("It was not sent."));
  const words = (error: unknown) => (error instanceof Said ? ` ${error.message}` : "");
  const signature = signatures[ready.coin];

  const missing = lost(ready.coin);
  if (missing) {
    const before = Array.from({ length: ready.coin }, (_, i) => lost(i)).find(Boolean);
    if (before) throw new Said(before instanceof Untold ? "Nobody can say yet whether your SOL was swapped. Look into your wallet before you try again." : `The swap for your first buy did not go through, so nothing was launched.${words(before)}`);
    if (missing instanceof Untold) throw new Unsure(mint, signature);
    throw new Said(`Your coin did not come out.${words(missing)}${ready.coin ? " What your SOL was swapped for is in your wallet." : ""}`);
  }
  if (lost(ready.split)) throw new Unsure(mint, signature, "Your coin is out, but its fees are not split, so it does not stand here.");
  const unbought = ready.buy === null ? null : lost(ready.buy);
  if (unbought) throw new Unsure(mint, signature, unbought instanceof Untold ? "Your coin is out. Nobody can say yet whether your first buy went through." : `Your coin is out, but your first buy did not go through.${words(unbought)}`);
  return { mint, signature };
}

/** What is paid for each compute unit right now, in millionths of a lamport. */
export const priceNow = resolveLivePriorityFeeMicroLamports;
