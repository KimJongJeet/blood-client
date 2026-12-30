// Asks our own node for everything that is known about a transaction.

import { askRpc } from "@/lib/ask-rpc";
import { reasonOf, type Trace, traced } from "@/lib/calls";
import { atNode } from "@/lib/door";
import type { ExplorerOverviewData, ExplorerTxDetailData, ExplorerTxSummary } from "@/lib/explorer-read";
import { PUMP_PROGRAM } from "@/lib/maker-read";

const TRACE = atNode("https://rpc.bloodclient.app/v1/trace");
const PATIENCE = 20_000;

/** Base58 of 64 bytes. */
export const isSignature = (text: string) => /^[1-9A-HJ-NP-Za-km-z]{64,90}$/.test(text);

async function ask(url: string, signal: AbortSignal, body?: object): Promise<{ status: number; data: unknown }> {
  try {
    const response = await fetch(url, { cache: "no-store", signal: AbortSignal.any([signal, AbortSignal.timeout(PATIENCE)]), ...(body && { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }) });
    return { status: response.status, data: await response.json() };
  } catch {
    return { status: 0, data: null };
  }
}

/** A transaction as it ran, or why there is none. The node runs it with the accounts as they were if it still has them,
 *  else with those of now, and `traced` decides whether that says anything. */
export async function seek(sig: string, signal: AbortSignal): Promise<Trace | "missing" | "away"> {
  const [kept, again, chain] = await Promise.all([
    ask(`${TRACE}/${sig}`, signal),
    ask(`${TRACE}/replay`, signal, { signature: sig, stateMode: "tip_replay", window: { maxSteps: 1 } }),
    ask(`/api/explorer/tx/${sig}?full=1`, signal),
  ]);
  const run = kept.status === 200 ? kept.data : again.status === 200 ? again.data : null;
  return traced(sig, run, chain.status === 200 ? (chain.data as ExplorerTxDetailData) : null) ?? (chain.status === 404 ? "missing" : "away");
}

/** So many calls make a good picture, and so many transactions are tried for one. */
const [ENOUGH, TRIES] = [6, 6];

/** The first of them that ran again just as it did on Solana and has something to show, or else the one that has the most. */
export async function pick(sigs: string[], signal: AbortSignal): Promise<Trace | null> {
  let best: Trace | null = null;
  for (const sig of sigs.slice(0, TRIES)) {
    const found = await seek(sig, signal);
    if (signal.aborted) return null;
    if (typeof found === "string" || !found.again) continue;
    if (found.calls.length >= ENOUGH) return found;
    if (!best || found.calls.length > best.calls.length) best = found;
  }
  return best;
}

/** The newest that failed at pump.fun after their first step, for a reason that can be said. */
export async function fallen(): Promise<string[]> {
  const { result } = await askRpc("getSignaturesForAddress", [PUMP_PROGRAM, { limit: 500 }]);
  if (!Array.isArray(result)) return [];
  return (result as { signature: string; err: { InstructionError?: [number, unknown] } | null }[]).filter(({ err }) => err?.InstructionError?.[0] && reasonOf(err)).map(({ signature }) => signature);
}

/** The newest trades that went through. */
export async function newest(signal: AbortSignal): Promise<ExplorerTxSummary[]> {
  const { status, data } = await ask("/api/explorer/overview", signal);
  if (status !== 200) return [];
  return ((data as ExplorerOverviewData).txs ?? []).filter(({ ok, execVerified, kind, symbol }) => ok && execVerified && (kind === "buy" || kind === "sell") && symbol);
}
