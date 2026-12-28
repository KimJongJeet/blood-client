import type { Keypair, PublicKey, Transaction, TransactionInstruction, VersionedTransaction } from "@solana/web3.js";
import { ask, Said, sleep } from "./ask";
import { readHoldings } from "./holdings";
import { jupiterSwap, type Quote } from "./quote";
import { makeRoom } from "./room";
import { SOL_MINT, type Token } from "./token";
import { signTransaction } from "./wallet";
import { CLOSED } from "./why";

// Everything a visitor signs: built here, signed in the wallet, sent by this site's server and followed until it is done.
// The Solana library is loaded with the first signature, not with the page.

/** Where a transaction is on its way. `step` counts from 0 when there is more than one to sign. */
export type Stage =
  | { at: "signing"; step: number; steps: number }
  | { at: "sending"; step: number; steps: number; signature: string }
  | { at: "done"; signature: string }
  | { at: "failed"; why: string };

type Tell = (stage: Stage) => void;

/** What the program needs, and room for the checks that a wallet puts in front of a transaction. */
const UNITS = 400_000;
/** Millionths of a lamport for each unit: 0.00004 SOL on top of the network's fee. */
const TIP = 100_000;
/** A blockhash is good for 150 blocks, which is less than this. */
const PATIENCE_MS = 60_000;

const chain = () => ask<{ blockhash: string; rent: { pool: number; mint: number }; open: boolean }>("/api/blockhash", { cache: "no-store" });

interface Order {
  instructions: TransactionInstruction[];
  /** Fresh keys that sign as well. */
  keys?: Keypair[];
}

/** Has the wallet sign one transaction, sends it and waits until it is done. Returns its signature. */
async function through(order: Order | string, user: string, tell: Tell, step: number, steps: number): Promise<string> {
  const web3 = await import("@solana/web3.js");
  let made: Transaction | VersionedTransaction;
  if (typeof order === "string") {
    made = web3.VersionedTransaction.deserialize(Buffer.from(order, "base64"));
    makeRoom(made);
  } else {
    const { blockhash, open } = await chain();
    // Said before the wallet opens: it would only warn of a transaction that cannot work.
    if (!open) throw new Said(CLOSED);
    made = new web3.Transaction({ feePayer: new web3.PublicKey(user), recentBlockhash: blockhash } as never).add(
      web3.ComputeBudgetProgram.setComputeUnitLimit({ units: UNITS }),
      web3.ComputeBudgetProgram.setComputeUnitPrice({ microLamports: TIP }),
      ...order.instructions,
    );
  }
  tell({ at: "signing", step, steps });
  const signed = await signTransaction(made).catch((error: unknown) => {
    const text = error instanceof Error ? error.message : "";
    throw new Said(/reject|cancel|denied|declin|refus/i.test(text) || !text ? "You said no in your wallet." : `Your wallet said: ${text.slice(0, 140)}`);
  });
  // The wallet signs first, because it may add checks of its own; the fresh keys sign what it hands back.
  if (typeof order !== "string" && order.keys?.length) (signed as Transaction).partialSign(...order.keys);
  const transaction = Buffer.from(signed.serialize()).toString("base64");
  const send = () => ask<{ signature: string }>("/api/send", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ transaction }) });
  const { signature } = await send();
  tell({ at: "sending", step, steps, signature });
  for (const start = Date.now(); Date.now() - start < PATIENCE_MS; await sleep(700)) {
    const answer = await ask<{ status: string; error?: string }>(`/api/tx/${signature}`, { cache: "no-store" }).catch(() => null);
    if (answer?.status === "done") return signature;
    if (answer?.status === "failed") throw new Said(answer.error);
  }
  throw new Said("It did not get through in time. Look into your wallet before you try again.");
}

/**
 * Runs orders one after the other and tells how far they are. Whatever goes wrong is told as well, never thrown.
 * Returns how many of them went through, and whether that was all.
 */
async function run(user: string, tell: Tell, orders: () => Promise<(Order | string)[]>): Promise<{ went: number; all: boolean }> {
  let went = 0;
  try {
    const list = await orders();
    let signature = "";
    for (const order of list) signature = await through(order, user, tell, went++, list.length);
    tell({ at: "done", signature });
    return { went, all: true };
  } catch (error) {
    if (!(error instanceof Said)) console.error(error);
    tell({ at: "failed", why: error instanceof Said ? error.message : "Something went wrong. Try again." });
    return { went: Math.max(went - 1, 0), all: false };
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
    if (quote.jupiter) return [await jupiterSwap(quote.jupiter, user)];
    const { amm, mintOf, key } = await tools();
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
