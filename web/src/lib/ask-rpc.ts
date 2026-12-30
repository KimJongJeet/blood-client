// A question to our own RPC, straight from the browser, and how long its answer took.

import { atNode } from "./door.ts";

/** The address that everybody uses. */
export const RPC_ENDPOINT = (typeof process !== "undefined" && process.env.NEXT_PUBLIC_RPC_URL?.trim()) || "https://rpc.bloodclient.app";
export const WS_ENDPOINT = (typeof process !== "undefined" && process.env.NEXT_PUBLIC_WS_URL?.trim()) || "wss://rpc.bloodclient.app/ws";
/** The same answers through this site, for a browser that does not get through. */
const FALLBACK_RPC_ENDPOINT = "/api/rpc";
const PATIENCE = 12_000;
/** Beyond this an answer is not taken apart, only its beginning is shown. */
const LARGE = 400_000;
const SHOWN = 2_400;

export type Answer = {
  /** Milliseconds from the question to the last byte, and those of them that the node itself needed. */
  ms: number;
  inside: number | null;
  /** What was asked for, if there is an answer. */
  result?: unknown;
  /** The answer as text, cut short if it is long, and how many characters it has in all. */
  text: string;
  size: number;
  problem: string | null;
};

/** Plain text needs no question before the question: a browser asks first whether it may send JSON to another host. */
async function post(url: string, body: string) {
  const started = performance.now();
  const response = await fetch(url, { method: "POST", headers: { "content-type": "text/plain" }, body, cache: "no-store", signal: AbortSignal.timeout(PATIENCE) });
  const raw = await response.text();
  return { raw, ms: Math.max(Math.round(performance.now() - started), 1), inside: Number.parseFloat(response.headers.get("x-blood-latency-ms") ?? "") };
}

export async function askRpc(method: string, params: unknown): Promise<Answer> {
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method, params });
  try {
    const { raw, ms, inside } = await post(atNode(RPC_ENDPOINT), body).catch(() => post(FALLBACK_RPC_ENDPOINT, body));
    return { ms, inside: Number.isFinite(inside) ? inside : null, size: raw.length, ...readAnswer(raw) };
  } catch {
    return { ms: 0, inside: null, size: 0, text: "", problem: "There is no answer right now." };
  }
}

/** What an answer says: its result as text, or what is wrong. */
export function readAnswer(raw: string): Pick<Answer, "result" | "text" | "problem"> {
  if (raw.length > LARGE) return { text: `${raw.slice(raw.indexOf('"result":') + 9, SHOWN)}…`, problem: null };
  try {
    const { result, error } = JSON.parse(raw) as { result?: unknown; error?: { message?: string } };
    if (error) return { text: "", problem: error.message ?? "That did not work." };
    const text = JSON.stringify(result, null, 2) ?? "null";
    return { result, text: text.length > SHOWN ? `${text.slice(0, SHOWN)}…` : text, problem: null };
  } catch {
    return { text: "", problem: "There is no answer right now." };
  }
}
