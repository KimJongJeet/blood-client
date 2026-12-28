import { Said, sleep } from "./ask.ts";

// What becomes of a transaction once it is signed. Our node takes it straight to whoever leads and looks for it in the
// blocks. If it does not turn up there in time, an RPC server sends it as well: the same signature lands only once.
// Whether it went through is always the RPC server's word, because our node reads transactions and does not run them.

/** What our node knows about a transaction. */
export interface Sent {
  /** How many leaders have all of it. */
  leaders: number;
  /** The block our node read it in, and how long after it was handed in. */
  slot?: number;
  ms?: number;
  /** Its blockhash ran out: no leader takes it any more. */
  over: boolean;
}

/** What this site's server says about it. */
export interface Look {
  status: "pending" | "done" | "failed";
  error?: string;
  /** The block it is in, as the RPC server has it. */
  slot?: number;
  node: Sent | null;
}

/** Who sent it, and what the RPC server has against it, if it would not. */
export interface Given {
  signature: string;
  by: "node" | "rpc";
  doubt?: string;
}

/** How far it is. `helped` means that an RPC server sent it, alone or as well. */
export interface Journey extends Omit<Sent, "over"> {
  signature: string;
  helped: boolean;
  doubt?: string;
}

/** Our node reads it within a second if the leader took it. After this long the RPC server is asked to send it, too. */
export const HELP_MS = 4_000;
/** A blockhash is good for 150 blocks, which is less than this. */
export const PATIENCE_MS = 60_000;
const STEP_MS = 400;

const count = (x: unknown) => (typeof x === "number" && Number.isSafeInteger(x) && x >= 0 ? x : undefined);

/** Reads our node's page about a transaction. Null if this is none. */
export function readSent(body: unknown): Sent | null {
  const { leaders, state, slot, ms } = (body ?? {}) as Record<string, unknown>;
  const [had, at, after] = [count(leaders), count(slot), count(ms)];
  if (had === undefined) return null;
  if (state === "read") return at === undefined || after === undefined ? null : { leaders: had, slot: at, ms: after, over: false };
  return state === "waiting" || state === "over" ? { leaders: had, over: state === "over" } : null;
}

interface Hands {
  /** Hands the transaction in, or asks for the RPC server's help if that is not the first time. */
  give(again: boolean): Promise<Given>;
  look(signature: string): Promise<Look>;
  tell(journey: Journey): void;
}

/**
 * Hands a signed transaction in and follows it until it went through. Throws a sentence if it did not, but never as long
 * as it still might: whoever tries again too early would pay twice.
 */
export async function follow({ give, look, tell }: Hands): Promise<Journey> {
  const { signature, by, doubt } = await give(false);
  let journey: Journey = { signature, helped: by === "rpc", leaders: 0, doubt };
  let asked = journey.helped;
  tell(journey);
  for (const start = Date.now(); Date.now() - start < PATIENCE_MS; await sleep(STEP_MS)) {
    const seen = await look(signature).catch(() => null);
    if (seen) {
      const { status, error, slot, node } = seen;
      journey = { ...journey, leaders: node?.leaders ?? journey.leaders, slot: node?.slot ?? slot, ms: node?.ms };
      if (status === "done") return journey;
      if (status === "failed") throw new Said(error);
      tell(journey);
      if (node?.over) break;
    }
    if (asked || journey.slot !== undefined || Date.now() - start < HELP_MS) continue;
    const help = await give(true).catch(() => null);
    if (!help) continue;
    asked = true;
    journey = { ...journey, helped: help.by === "rpc", doubt: help.doubt };
    tell(journey);
  }
  if (journey.slot !== undefined) throw new Said(`It is in block ${journey.slot.toLocaleString("en-US")}, but nobody has said yet whether it went through. Look into your wallet before you try again.`);
  throw new Said(journey.doubt ?? "It did not get through in time. Look into your wallet before you try again.");
}

/** How far a transaction is, in plain words. Our node gets no credit for what an RPC server sent. */
export function inWords({ helped, leaders, slot, ms, doubt }: Journey): string {
  if (slot === undefined && doubt) return `It may not go through. ${doubt.replace(/ Try again.*$/, "")}`;
  const where = slot === undefined ? "" : `In block ${slot.toLocaleString("en-US")}${ms === undefined ? "" : `, ${(ms / 1_000).toFixed(1)} s after it was sent`}.`;
  if (helped) return `${leaders ? "Our node and an RPC server both sent it." : "An RPC server sent it this time."} ${where}`.trim();
  if (leaders) return `Our node sent it straight to ${leaders === 1 ? "the leader" : `${leaders} leaders`}. ${where}`.trim();
  return where || "Our node has it and waits for the next leader.";
}
