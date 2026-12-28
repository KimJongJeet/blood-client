import type { Keypair, PublicKey, TransactionInstruction } from "@solana/web3.js";
import { ask, Said } from "./ask";
import { readHoldings } from "./holdings";
import { follow, type Given, type Journey, type Look } from "./journey";
import type { Quote } from "./quote";
import { SOL_MINT, type Token } from "./token";
import { signTransaction } from "./wallet";
import { CLOSED } from "./why";

// Everything a visitor signs: built here, signed in the wallet, and followed on its way to the chain until it is done.
// The Solana library is loaded with the first signature, not with the page.

/** Where a transaction is on its way. `step` counts from 0 when there is more than one to sign. */
export type Stage =
  | { at: "signing"; step: number; steps: number }
  | { at: "sending"; step: number; steps: number; journey: Journey }
  | { at: "done"; journey: Journey }
  | { at: "failed"; why: string };

type Tell = (stage: Stage) => void;

/** Room for the checks that a wallet puts in front of a transaction, what nearly every swap may use together with that, and
 *  what the chain allows at the most. */
const [ROOM, UNITS, MOST_UNITS] = [200_000, 400_000, 1_400_000];
/** Millionths of a lamport for each unit: 0.00004 SOL on top of the network's fee. */
const TIP = 100_000;

const chain = () => ask<{ blockhash: string; rent: { pool: number; mint: number }; open: boolean }>("/api/blockhash?pools", { cache: "no-store" });

interface Order {
  instructions: TransactionInstruction[];
  /** Fresh keys that sign as well. */
  keys?: Keypair[];
  /** Set if our own program has no part in it. Then nobody has to look whether that is there. */
  elsewhere?: true;
  /** What it needs at the most, if that may be more than usual. */
  work?: number;
}

/** Has the wallet sign one transaction, sends it and waits until it is done. Returns how it got there. */
async function through(order: Order, user: string, tell: Tell, step: number, steps: number): Promise<Journey> {
  const web3 = await import("@solana/web3.js");
  const { blockhash, open } = order.elsewhere ? { ...(await ask<{ blockhash: string }>("/api/blockhash", { cache: "no-store" })), open: true } : await chain();
  // Said before the wallet opens: it would only warn of a transaction that cannot work.
  if (!open) throw new Said(CLOSED);
  const made = new web3.Transaction({ feePayer: new web3.PublicKey(user), recentBlockhash: blockhash } as never).add(
    web3.ComputeBudgetProgram.setComputeUnitLimit({ units: Math.min(Math.max(UNITS, ROOM + (order.work ?? 0)), MOST_UNITS) }),
    web3.ComputeBudgetProgram.setComputeUnitPrice({ microLamports: TIP }),
    ...order.instructions,
  );
  tell({ at: "signing", step, steps });
  const signed = await signTransaction(made).catch((error: unknown) => {
    const text = error instanceof Error ? error.message : "";
    throw new Said(/reject|cancel|denied|declin|refus/i.test(text) || !text ? "You said no in your wallet." : `Your wallet said: ${text.slice(0, 140)}`);
  });
  // The wallet signs first, because it may add checks of its own; the fresh keys sign what it hands back.
  if (order.keys?.length) signed.partialSign(...order.keys);
  const transaction = Buffer.from(signed.serialize()).toString("base64");
  return follow({
    give: (again) => ask<Given>("/api/send", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ transaction, again }) }),
    look: (signature) => ask<Look>(`/api/tx/${signature}`, { cache: "no-store" }),
    tell: (journey) => tell({ at: "sending", step, steps, journey }),
  });
}

/**
 * Runs orders one after the other and tells how far they are. Whatever goes wrong is told as well, never thrown.
 * Returns how many of them went through, and whether that was all.
 */
async function run(user: string, tell: Tell, orders: () => Promise<Order[]>): Promise<{ went: number; all: boolean }> {
  const went: Journey[] = [];
  try {
    const list = await orders();
    for (const order of list) went.push(await through(order, user, tell, went.length, list.length));
    tell({ at: "done", journey: went[went.length - 1] });
    return { went: went.length, all: true };
  } catch (error) {
    if (!(error instanceof Said)) console.error(error);
    tell({ at: "failed", why: error instanceof Said ? error.message : "Something went wrong. Try again." });
    return { went: went.length, all: false };
  } finally {
    void readHoldings();
  }
}

async function tools() {
  const [web3, amm] = await Promise.all([import("@solana/web3.js"), import("./amm")]);
  const mintOf = ({ mint, newer }: Pick<Token, "mint" | "newer">) => ({ mint: new web3.PublicKey(mint), program: newer ? amm.TOKEN_2022 : amm.TOKEN });
  return { web3, amm, mintOf, key: (text: string) => new web3.PublicKey(text) };
}

export const doSwap = (user: string, quote: Quote, tell: Tell) =>
  run(user, tell, async () => {
    const { amm, mintOf, key } = await tools();
    if (quote.pump) {
      const { pumpSwap } = await import("./pump-trade");
      return [{ instructions: pumpSwap(key(user), { ...quote.pump, amount: quote.amount, out: quote.out, least: quote.least }), elsewhere: true }];
    }
    if (quote.venue) {
      const { venueSwap, workOf } = await import("./venue-trade");
      const { at, forward, turns } = quote.venue;
      return [{ instructions: venueSwap(key(user), { venue: at, forward, amount: quote.amount, least: quote.least }), elsewhere: true, work: workOf(turns) }];
    }
    const { view, into, outOf } = quote.pool!;
    const me = key(user);
    const [from, to] = [mintOf(into), mintOf(outOf)];
    const instructions = [
      ...(into.mint === SOL_MINT ? amm.wrap(me, quote.amount) : []),
      amm.makeAccount(me, me, to),
      amm.swap({ program: amm.PROGRAM, user: me, pool: key(view.address), from: { ...from, vault: key(into.vault) }, to: { ...to, vault: key(outOf.vault) } }, quote.amount, quote.least),
      ...(into.mint === SOL_MINT || outOf.mint === SOL_MINT ? [amm.unwrap(me)] : []),
    ];
    return [{ instructions }];
  });

/** The two sides of a pool that lies on the chain, as the program's client wants them. */
interface Place {
  address: string;
  sharesMint: string;
  a: Pick<Token, "mint" | "newer"> & { vault: string };
  b: Pick<Token, "mint" | "newer"> & { vault: string };
}

type Tools = Awaited<ReturnType<typeof tools>>;

function filling({ amm, mintOf, key }: Tools, me: PublicKey, { address, sharesMint, a, b }: Place) {
  const pool = { address: key(address), sharesMint: key(sharesMint), a: { vault: key(a.vault) }, b: { vault: key(b.vault) } };
  return { program: amm.PROGRAM, user: me, pool, a: mintOf(a), b: mintOf(b) };
}

function put(t: Tools, me: PublicKey, place: Place, a: bigint, b: bigint, leastShares: bigint): TransactionInstruction[] {
  const of = filling(t, me, place);
  const sol = place.a.mint === SOL_MINT ? a : place.b.mint === SOL_MINT ? b : null;
  return [
    ...(sol === null ? [] : t.amm.wrap(me, sol)),
    t.amm.makeAccount(me, me, { mint: of.pool.sharesMint, program: t.amm.TOKEN }),
    t.amm.deposit(of, a, b, leastShares),
    ...(sol === null ? [] : [t.amm.unwrap(me)]),
  ];
}

export const addTo = (user: string, place: Place, a: bigint, b: bigint, leastShares: bigint, tell: Tell) =>
  run(user, tell, async () => {
    const t = await tools();
    return [{ instructions: put(t, t.key(user), place, a, b, leastShares) }];
  });

export const takeFrom = (user: string, place: Place, shares: bigint, leastA: bigint, leastB: bigint, tell: Tell) =>
  run(user, tell, async () => {
    const t = await tools();
    const me = t.key(user);
    const of = filling(t, me, place);
    const sol = place.a.mint === SOL_MINT || place.b.mint === SOL_MINT;
    return [{ instructions: [t.amm.makeAccount(me, me, of.a), t.amm.makeAccount(me, me, of.b), t.amm.withdraw(of, shares, leastA, leastB), ...(sol ? [t.amm.unwrap(me)] : [])] }];
  });

/**
 * Opens a pool and puts the first tokens in, which set its price. That is two transactions, because one would be too
 * long. Returns the pool's address as soon as there is one: whoever stops halfway finds the empty pool there.
 */
export async function openWith(user: string, a: Token, b: Token, amountA: bigint, amountB: bigint, fee: number, tell: Tell): Promise<string | null> {
  let address = "";
  const { went } = await run(user, tell, async () => {
    const t = await tools();
    const me = t.key(user);
    const [pool, shares] = [t.web3.Keypair.generate(), t.web3.Keypair.generate()];
    const [mintA, mintB] = [t.mintOf(a), t.mintOf(b)];
    const { rent } = await chain();
    const authority = t.amm.authorityOf(pool.publicKey, t.amm.PROGRAM);
    address = pool.publicKey.toBase58();
    const vault = (of: typeof mintA) => t.amm.accountOf(authority, of).toBase58();
    const place: Place = { address, sharesMint: shares.publicKey.toBase58(), a: { ...a, vault: vault(mintA) }, b: { ...b, vault: vault(mintB) } };
    return [
      { instructions: t.amm.openPool({ program: t.amm.PROGRAM, payer: me, pool: pool.publicKey, sharesMint: shares.publicKey, a: mintA, b: mintB, fee, rent }), keys: [pool, shares] },
      // Nobody else can have put anything in between and changed what the shares are worth: then this one fails.
      { instructions: put(t, me, place, amountA, amountB, t.amm.stake(amountA, amountB, { shares: 0n, a: { has: 0n }, b: { has: 0n } })?.shares ?? 1n) },
    ];
  });
  return went ? address : null;
}
