// Asks our own node for everything that is known about a transaction.

import { askRpc } from "@/lib/ask-rpc";
import { reasonOf, type Trace, traced } from "@/lib/calls";
import { atNode } from "@/lib/door";
import type { ExplorerBlockDetailData, ExplorerOverviewData, ExplorerTxDetailData, ExplorerTxSummary } from "@/lib/explorer-read";
import { parseRun, runOf, type Step } from "@/lib/machine";

const TRACE = atNode("https://rpc.bloodclient.app/v1/trace");
const PATIENCE = 20_000;
/** So many instructions of a run the node gives at once. */
const WINDOW = 512;

/** Base58 of 64 bytes. */
export const isSignature = (text: string) => /^[1-9A-HJ-NP-Za-km-z]{64,90}$/.test(text);

type Answer = { status: number; data: unknown };

async function ask(url: string, signal: AbortSignal, body?: object, read: (text: string) => unknown = JSON.parse): Promise<Answer> {
  try {
    const response = await fetch(url, { cache: "no-store", signal: AbortSignal.any([signal, AbortSignal.timeout(PATIENCE)]), ...(body && { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }) });
    return { status: response.status, data: read(await response.text()) };
  } catch {
    return { status: 0, data: null };
  }
}

/** The node says so itself when it has no time, and it is no answer about the transaction. */
const busy = ({ status }: Answer) => status === 0 || status === 429 || status >= 500;

/** The run with the accounts as they were, if the node has `kept` them, or with those that it has now. */
async function replay(sig: string, from: number, kept: boolean, signal: AbortSignal): Promise<Answer> {
  const to = from + WINDOW;
  for (let wait = 300; ; wait *= 2.5) {
    const answer = await (kept ? ask(`${TRACE}/${sig}?from=${from}&to=${to}`, signal, undefined, parseRun) : ask(`${TRACE}/replay`, signal, { signature: sig, stateMode: "tip_replay", window: { from, to } }, parseRun));
    if (!busy(answer) || signal.aborted || wait > 2_000) return answer;
    await new Promise((resolve) => setTimeout(resolve, wait));
  }
}

/** With `later` the node had no time to run it, and this is only what the chain keeps. */
export type Found = Trace & { later: boolean };

/** A transaction as it ran, or why there is none. `traced` decides whether a run with other accounts says anything. */
export async function seek(sig: string, signal: AbortSignal): Promise<Found | "missing" | "away"> {
  const [kept, again, chain] = await Promise.all([replay(sig, 0, true, signal), replay(sig, 0, false, signal), ask(`/api/explorer/tx/${sig}?full=1`, signal)]);
  const run = kept.status === 200 ? kept.data : again.status === 200 ? again.data : null;
  const trace = traced(sig, run, chain.status === 200 ? (chain.data as ExplorerTxDetailData) : null);
  return trace ? { ...trace, later: !run && busy(again) } : chain.status === 404 ? "missing" : "away";
}

/** More instructions of a run, or why there are none. It runs anew for them, so it has to be the same run still. */
export async function look({ sig, run }: Trace, from: number, signal: AbortSignal): Promise<Step[] | "changed" | "away"> {
  const { status, data } = await replay(sig, from, run!.kept, signal);
  if (status !== 200) return "away";
  const found = runOf(data);
  return found?.units === run!.units && found.total === run!.total && found.steps[0]?.n === from ? found.steps : "changed";
}

/** So many calls make a good picture, and so many transactions are tried for one. */
const [ENOUGH, TRIES] = [6, 6];

/** The first of them that ran again just as it did on Solana and has something to show, or else the one that has the most. */
export async function pick(sigs: string[], signal: AbortSignal): Promise<Found | null> {
  let best: Found | null = null;
  for (const sig of sigs.slice(0, TRIES)) {
    const found = await seek(sig, signal);
    if (signal.aborted) return null;
    if (typeof found === "string" || !found.run) continue;
    if (found.calls.length >= ENOUGH) return found;
    if (!best || found.calls.length > best.calls.length) best = found;
  }
  return best;
}

const PUMP_SWAP = "pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA";
/** The number that it gives when the price has moved, and that hardly anybody else has. */
const SLIPPED = 6040;

/** The newest that failed at PumpSwap for a reason that can be said. */
export async function fallen(): Promise<string[]> {
  const { result } = await askRpc("getSignaturesForAddress", [PUMP_SWAP, { limit: 500 }]);
  if (!Array.isArray(result)) return [];
  const failed = (result as { signature: string; err: { InstructionError?: [number, { Custom?: number }] } | null }[]).filter(({ err }) => err?.InstructionError?.[0] && reasonOf(err));
  const slipped = ({ err }: (typeof failed)[number]) => Number(err!.InstructionError![1].Custom === SLIPPED);
  return failed.sort((a, b) => slipped(b) - slipped(a)).map(({ signature }) => signature);
}

const trades = (txs: ExplorerTxSummary[] = []) => txs.filter(({ ok, execVerified, kind, symbol }) => ok && execVerified && (kind === "buy" || kind === "sell") && symbol);

/** Trades of the last two minutes. The node sets the accounts for these runs forward every two minutes, and what came right after
 *  that place still finds them as they were: those trades stand first. */
export async function newest(signal: AbortSignal): Promise<ExplorerTxSummary[]> {
  const { status, data } = await ask("/api/explorer/overview", signal);
  const now = status === 200 ? trades((data as ExplorerOverviewData).txs) : [];
  if (!now.length) return [];
  const { accountsSlot } = ((await replay(now[0].sig, 0, false, signal)).data ?? {}) as { accountsSlot?: number };
  if (!accountsSlot) return now;
  const blocks = await Promise.all([1, 2].map((after) => ask(`/api/explorer/block/${accountsSlot + after}`, signal)));
  return [...blocks.flatMap(({ data }) => trades((data as ExplorerBlockDetailData | null)?.txs)), ...now];
}
