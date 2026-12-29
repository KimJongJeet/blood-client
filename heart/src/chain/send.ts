/** Tries, signs and sends a transaction, and follows it until its fate is known. */
import { ComputeBudgetProgram, PublicKey, TransactionMessage, VersionedTransaction, type Keypair, type TransactionInstruction } from "@solana/web3.js";
import bs58 from "bs58";
import type { Rpc } from "./rpc.ts";
import type { Tx } from "./tx.ts";

const PACKET_BYTES = 1_232;
const MOST_UNITS = 1_400_000;
/** The most that goes to the priority fee of one transaction, in lamports, and what a unit costs when nobody says. */
const MOST_PRIORITY = 200_000;
const USUAL_PRICE = 50_000;
const LOOK_MS = 500;
const RESEND_MS = 2_000;

export interface Letter {
  signature: string;
  /** Base64. */
  raw: string;
  lastValidBlockHeight: number;
}

export class Post {
  readonly #rpc: Rpc;
  readonly #keypair: Keypair;
  readonly #nodeUrl: string | null;
  readonly #sendKey: string | null;

  constructor(rpc: Rpc, keypair: Keypair, nodeUrl: string | null = null, sendKey?: string | null) {
    this.#rpc = rpc;
    this.#keypair = keypair;
    this.#nodeUrl = nodeUrl ? nodeUrl.trim().replace(/\/+$/, "").replace(/\/send$/, "") || null : null;
    this.#sendKey = (sendKey === undefined ? process.env.SEND_KEY : sendKey)?.trim() || null;
  }

  /** Throws only when nothing was sent. After that it may be on the chain, and `settle` has to be asked. */
  async send(instructions: TransactionInstruction[], place: PublicKey): Promise<Letter> {
    const units = await this.#rehearse(instructions);
    const limit = Math.min(MOST_UNITS, Math.ceil(units * 1.3) + 20_000);
    const price = Math.min(await this.#price(place), Math.floor((MOST_PRIORITY * 1e6) / limit));
    const { value } = await this.#rpc.call<{ value: { blockhash: string; lastValidBlockHeight: number } }>("getLatestBlockhash", [{ commitment: "confirmed" }]);
    if (typeof value.blockhash !== "string" || !Number.isSafeInteger(value.lastValidBlockHeight)) throw new Error("the node gave no blockhash");
    const tx = this.#compile(instructions, limit, price, value.blockhash);
    tx.sign([this.#keypair]);
    const bytes = tx.serialize();
    if (bytes.length > PACKET_BYTES) throw new Error(`the transaction has ${bytes.length} bytes, and ${PACKET_BYTES} is the most`);
    const letter = { signature: bs58.encode(tx.signatures[0] as Uint8Array), raw: Buffer.from(bytes).toString("base64"), lastValidBlockHeight: value.lastValidBlockHeight };
    void this.#post(letter);
    return letter;
  }

  /** Runs it on the node without sending it. */
  async #rehearse(instructions: TransactionInstruction[]): Promise<number> {
    const draft = this.#compile(instructions, MOST_UNITS, 0, PublicKey.default.toBase58());
    const { value } = await this.#rpc.call<{ value: { err: unknown; logs?: string[] | null; unitsConsumed?: number } }>("simulateTransaction", [
      Buffer.from(draft.serialize()).toString("base64"),
      { encoding: "base64", commitment: "confirmed", sigVerify: false, replaceRecentBlockhash: true },
    ]);
    if (value.err) {
      const said = value.logs?.find((one) => /AnchorError|Error Message/i.test(one)) ?? value.logs?.findLast((one) => /error|insufficient|failed/i.test(one)) ?? "";
      throw new Error(`refused: ${JSON.stringify(value.err)} ${said}`.trim());
    }
    if (!value.unitsConsumed) throw new Error("the simulation did not say what it takes");
    return value.unitsConsumed;
  }

  #compile(instructions: TransactionInstruction[], limit: number, price: number, blockhash: string): VersionedTransaction {
    return new VersionedTransaction(
      new TransactionMessage({
        payerKey: this.#keypair.publicKey,
        recentBlockhash: blockhash,
        instructions: [ComputeBudgetProgram.setComputeUnitLimit({ units: limit }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: price }), ...instructions],
      }).compileToV0Message(),
    );
  }

  /**
   * What Blood RPC's 0-RPC Blood SVM `getPriorityFeeEstimate` oracle (or fallback RPC) quotes for a place in the next
   * blocks, in microlamports per compute unit. Falls back to `USUAL_PRICE` when unavailable or non-positive.
   */
  async #price(place: PublicKey): Promise<number> {
    try {
      const { priorityFeeEstimate } = await this.#rpc.call<{ priorityFeeEstimate?: number }>(
        "getPriorityFeeEstimate",
        [{ accountKeys: [place.toBase58()], options: { priorityLevel: "High" } }],
        { retries: 0, timeoutMs: 4_000 },
      );
      return typeof priorityFeeEstimate === "number" && Number.isFinite(priorityFeeEstimate) && priorityFeeEstimate > 0
        ? Math.ceil(priorityFeeEstimate)
        : USUAL_PRICE;
    } catch {
      return USUAL_PRICE;
    }
  }

  /**
   * Whether the node took it says nothing for sure, so nobody waits for that. `#fate` finds out.
   * Sends through the RPC failover chain (Blood RPC -> Blood Node 4-leader QUIC first) and, when configured, fires a
   * parallel raw-bytes POST directly to Blood Node's `/send` QUIC courier so claims and dev buybacks keep reaching
   * Solana leaders even during a Vercel deploy.
   */
  async #post({ raw }: Letter): Promise<void> {
    const tasks: Promise<unknown>[] = [
      this.#rpc
        .call("sendTransaction", [raw, { encoding: "base64", skipPreflight: true, maxRetries: 0 }], { retries: 0, timeoutMs: 4_000 })
        .catch(() => {}),
    ];
    if (this.#nodeUrl) {
      const headers: Record<string, string> = { "content-type": "application/octet-stream" };
      if (this.#sendKey) headers["x-send-key"] = this.#sendKey;
      tasks.push(
        fetch(`${this.#nodeUrl}/send`, {
          method: "POST",
          headers,
          body: Buffer.from(raw, "base64"),
          redirect: "error",
          signal: AbortSignal.timeout(4_000),
        }).catch(() => {}),
      );
    }
    await Promise.all(tasks);
  }

  /**
   * Sends it again and again until it has landed, or never can and has moved nothing. Never gives up before that is
   * known, however long the node is silent: whoever asks may do the same thing again only after a "lost".
   */
  async settle(letter: Letter): Promise<Tx | "lost"> {
    let sent = performance.now();
    let trouble = "";
    for (;;) {
      try {
        const { fate, open } = await this.#fate(letter);
        if (fate === "lost") return "lost";
        // The list of the node can be ahead of its archive.
        const tx = fate === "landed" ? await this.#rpc.transaction(letter.signature) : null;
        if (tx) return tx;
        if (open && performance.now() - sent >= RESEND_MS) {
          sent = performance.now();
          void this.#post(letter);
        }
        trouble = "";
      } catch (error) {
        const text = (error as Error).message;
        if (text !== trouble) console.error(`Nobody says what became of ${letter.signature}: ${text}`);
        trouble = text;
      }
      await new Promise((done) => setTimeout(done, LOOK_MS));
    }
  }

  /**
   * One look. Throws when the node does not answer, and nobody may read that as "it did not land".
   *
   * That nobody has heard of it means nothing by itself. Only once the final height is past the last valid one does
   * every block that could hold the transaction exist and stand for good. So it is asked for once more after that is
   * known, and only if it is unknown then as well will it never land.
   */
  async #fate({ signature, lastValidBlockHeight }: Letter): Promise<{ fate: "landed" | "lost" | null; open: boolean }> {
    const options = { retries: 0, timeoutMs: 5_000 };
    const ask = async () => {
      const { context, value } = await this.#rpc.call<{ context: { slot: number }; value: ({ err: unknown; confirmationStatus?: string | null } | null)[] }>(
        "getSignatureStatuses",
        [[signature], { searchTransactionHistory: true }],
        options,
      );
      if (value[0] === undefined) throw new Error("getSignatureStatuses: an answer without a status");
      return { slot: context.slot, found: value[0] };
    };
    const verdict = ({ err, confirmationStatus }: { err: unknown; confirmationStatus?: string | null }) => {
      const final = confirmationStatus === "finalized";
      // After a failure the heart does the same again, so that verdict waits until no fork can take it back.
      return { fate: err ? (final ? ("lost" as const) : null) : final || confirmationStatus === "confirmed" ? ("landed" as const) : null, open: false };
    };
    const [first, final] = await Promise.all([ask(), this.#rpc.call<{ absoluteSlot: number; blockHeight: number }>("getEpochInfo", [{ commitment: "finalized" }], options)]);
    if (first.found) return verdict(first.found);
    const past = final.blockHeight - lastValidBlockHeight;
    if (!(past > 0)) return { fate: null, open: true };
    const second = await ask();
    if (second.found) return verdict(second.found);
    // Another node may have answered this time. Its word counts when it has passed the last block that could hold the
    // transaction. A block takes at least one slot, so that block is at least this far back.
    if (second.slot < final.absoluteSlot - (past - 1)) return { fate: null, open: false };
    // The search above hides troubles of the archive behind "not found". This one does not.
    const archived = await this.#rpc.transaction(signature, "finalized");
    return { fate: archived && !archived.failed ? "landed" : "lost", open: false };
  }
}
