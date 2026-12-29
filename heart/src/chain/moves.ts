/** What the heart has done, read back from its wallet's own history. */
import { ammCreatorVaultPda, normalizeQuoteMint, PUMP_AMM_PROGRAM_ID, PUMP_PROGRAM_ID, pumpIdl, quoteAta } from "@pump-fun/pump-sdk";
import { pumpAmmJson } from "@pump-fun/pump-sdk/swap";
import { PublicKey, TransactionInstruction } from "@solana/web3.js";
import type { Move } from "../types.ts";
import type { Pump } from "./pump.ts";
import type { Listed, Rpc } from "./rpc.ts";
import type { Tx } from "./tx.ts";

/** They mark the heart's own transactions, so nothing else in the wallet's history can be taken for them. */
export const MEMOS = { buy: "bloodclient:buy", node: "bloodclient:node" } as const;
const MEMO = new PublicKey("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");

export const memo = (text: string): TransactionInstruction => new TransactionInstruction({ programId: MEMO, keys: [], data: Buffer.from(text) });

/**
 * An Anchor program tells an event by calling itself, with a signature that only the program can give. So nobody else
 * can put one into a transaction. This stands in front of every event, then comes the event's own mark.
 */
const EVENT = "e445a52e51cb9a1d";
const markOf = (idl: { events: { name: string; discriminator: number[] }[] }, name: string) => Buffer.from(idl.events.find((one) => one.name === name)?.discriminator ?? []).toString("hex");
/** What the programs say when creator fees leave a vault: on the curve side, and on the pool's. */
const PAID = new Map([
  [PUMP_PROGRAM_ID.toBase58(), markOf(pumpIdl, "CollectCreatorFeeEvent")],
  [PUMP_AMM_PROGRAM_ID.toBase58(), markOf(pumpAmmJson, "CollectCoinCreatorFeeEvent")],
]);

/** Creator fees that left pump.fun's vaults for this wallet in this transaction, whoever sent it. */
function claimed(tx: Tx, { pair }: Pump, wallet: PublicKey): bigint {
  const vault = quoteAta(ammCreatorVaultPda(wallet), pair.mint, pair.program);
  return tx.instructions.reduce((sum, { program, inner, data }) => {
    if (!inner || !data || data.length < 96 || data.toString("hex", 0, 8) !== EVENT || data.toString("hex", 8, 16) !== PAID.get(program)) return sum;
    // Both events are alike so far: the time, the creator, the amount, and then where it came from.
    if (!data.subarray(24, 56).equals(wallet.toBytes())) return sum;
    const what = new PublicKey(data.subarray(64, 96));
    const ours = program === PUMP_PROGRAM_ID.toBase58() ? normalizeQuoteMint(what).equals(pair.mint) : what.equals(vault);
    return ours ? sum + data.readBigUInt64LE(56) : sum;
  }, 0n);
}

/** What a transaction was for the heart. Null when it was nothing of the three. */
export function moveOf(tx: Tx, pump: Pump, wallet: PublicKey): Move | null {
  if (tx.failed) return null;
  const us = wallet.toBase58();
  const { pair, mint, volumes } = pump;
  const base = { signature: tx.signature, at: tx.time ?? Date.now() };
  const texts = tx.payer === us ? tx.instructions.filter((one) => !one.inner && one.program === MEMO.toBase58()).map((one) => one.text ?? one.data?.toString("utf8")) : [];
  // The wallet's own accounts count as the wallet, so what an account costs is not taken for a part of the move.
  const left = () => (pair.sol ? tx.left(us, volumes) : -tx.gained(us, pair.mint.toBase58()));
  if (texts.includes(MEMOS.buy)) return { ...base, kind: "buy", spent: left(), bought: tx.gained(us, mint.toBase58()) };
  if (texts.includes(MEMOS.node)) return { ...base, kind: "node", paid: left() };
  const received = claimed(tx, pump, wallet);
  return received > 0n ? { ...base, kind: "claim", received } : null;
}

const PAGE = 1_000;
const AT_ONCE = 5;
/** So long after a transaction showed up nothing older can still turn up. Nodes write their lists a moment late. */
const SETTLED_MS = 120_000;

/** Every move of the wallet since the coin's launch. After the first time only what is new is read. */
export class Ledger {
  readonly #rpc: Rpc;
  readonly #pump: Pump;
  readonly #wallet: PublicKey;
  /** Every transaction that was looked at, by its signature. */
  readonly #known = new Map<string, { slot: number; move: Move | null; seen: number }>();

  constructor(rpc: Rpc, pump: Pump, wallet: PublicKey) {
    this.#rpc = rpc;
    this.#pump = pump;
    this.#wallet = wallet;
  }

  /** A transaction whose fate is known before the lists have it. */
  add(tx: Tx): Move | null {
    const move = moveOf(tx, this.#pump, this.#wallet);
    this.#known.set(tx.signature, { slot: tx.slot, move, seen: this.#known.get(tx.signature)?.seen ?? Infinity });
    return move;
  }

  /** Throws rather than leave something out. */
  async read(): Promise<Move[]> {
    const listed = await this.#list();
    const fresh = listed.filter(({ signature }) => !this.#known.has(signature));
    for (let from = 0; from < fresh.length; from += AT_ONCE) {
      const some = fresh.slice(from, from + AT_ONCE);
      const validSigs = some.filter(({ err }) => !err).map(({ signature }) => signature);
      const fetched = validSigs.length > 0 ? await this.#rpc.transactions(validSigs) : [];
      let cursor = 0;
      for (const { signature, slot, err } of some) {
        if (err) {
          this.#known.set(signature, { slot, move: null, seen: Infinity });
        } else {
          const tx = fetched[cursor++] ?? null;
          if (tx) this.add(tx);
          else throw new Error(`the node lists ${signature} and cannot read it yet`);
        }
      }
    }
    // Only now, when all of them are read: from here on they need not be listed again.
    const now = performance.now();
    for (const { signature } of listed) {
      const one = this.#known.get(signature);
      if (one) one.seen = Math.min(one.seen, now);
    }
    return [...this.#known.values()]
      .filter(({ slot }) => slot >= this.#pump.born)
      .sort((a, b) => a.slot - b.slot)
      .flatMap(({ move }) => move ?? []);
  }

  /** What names the wallet, oldest first: since the launch, or since what is settled. */
  async #list(): Promise<Listed[]> {
    const old = performance.now() - SETTLED_MS;
    let until: { signature: string; slot: number } | undefined;
    for (const [signature, { slot, seen }] of this.#known) if (seen <= old && slot >= (until?.slot ?? 0)) until = { signature, slot };
    const found: Listed[] = [];
    for (let before: string | undefined; ; ) {
      const page = await this.#rpc.signatures(this.#wallet.toBase58(), { limit: PAGE, ...(before ? { before } : {}), ...(until ? { until: until.signature } : {}) });
      found.push(...page.filter(({ slot }) => slot >= this.#pump.born));
      const last = page.at(-1);
      if (!last || last.slot < this.#pump.born) return found.reverse();
      before = last.signature;
    }
  }
}
