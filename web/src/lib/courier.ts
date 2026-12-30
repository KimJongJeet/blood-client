import "server-only";
import { readSent, type Sent } from "./journey";
import { ADDRESS } from "./rpc";

// Our node as the way to the leaders. It takes transactions only from somebody who knows SEND_KEY, so a browser never
// talks to it. Whenever it does not answer, the caller has another way: nothing here throws.

const NODE_URL = (process.env.NODE_URL ?? "http://127.0.0.1:4790").trim().replace(/\/+$/, "");
const KEY = (process.env.SEND_KEY ?? "").trim();
/** It answers within milliseconds. If it takes this long, something is wrong and the other way is faster. */
const PATIENCE_MS = 1_000;
/** Somebody asks again and again how far a transaction is. A silent node must not hold up what the RPC server says. */
const GLANCE_MS = 400;

const way = (ms: number): RequestInit => ({ headers: { "x-send-key": KEY }, cache: "no-store", redirect: "error", signal: AbortSignal.timeout(ms) });

async function ask(path: string, ms = PATIENCE_MS): Promise<Response | null> {
  try {
    const answer = await fetch(NODE_URL + path, way(ms));
    return answer.ok ? answer : null;
  } catch {
    return null;
  }
}

/** A blockhash from a block that our node read. It also has the node open its lines to the leaders. Null while it does not follow the chain. */
export async function hashFromNode(): Promise<string | null> {
  const page = (await (await ask("/blockhash"))?.json().catch(() => null)) as { blockhash?: unknown } | null | undefined;
  return typeof page?.blockhash === "string" && ADDRESS.test(page.blockhash) ? page.blockhash : null;
}

/** Hands a signed transaction to our node. Answers whether it took it, and null if it said nothing in time: then it may have it. */
export async function giveToNode(transaction: Uint8Array<ArrayBuffer>): Promise<boolean | null> {
  if (!KEY) return false;
  try {
    return (await fetch(NODE_URL + "/send", { method: "POST", body: transaction, ...way(PATIENCE_MS) })).ok;
  } catch (error) {
    return error instanceof Error && error.name === "TimeoutError" ? null : false;
  }
}

/** What our node knows about a transaction. */
export const seenByNode = async (signature: string): Promise<Sent | null> => readSent(await (await ask(`/sent/${signature}`, GLANCE_MS))?.json().catch(() => null));
