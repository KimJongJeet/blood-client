import { plain } from "@/lib/format";
import { byActivity, byCount, idle, type Launch, type LaunchPage } from "@/lib/launch";
import { readNode } from "@/lib/node";
import { refuse, shared } from "@/lib/rpc";

export const dynamic = "force-dynamic";
export const preferredRegion = ["fra1", "cdg1", "lhr1"];

/** Of all the coins the node hands out everybody gets this many: the newest, and of the older ones those with the most
 *  transactions lately and ever. */
const NEWEST = 100;
const BUSIEST = 60;
const MOST_NAMED = 20;
/** Whoever has them already and asks every second for the `?newest` gets no more than this. */
const JUST_NOW = 12;
/** An answer older than this is the last one of a node that has gone quiet. */
const QUIET_MS = 15_000;

export async function GET(request: Request) {
  const few = new URL(request.url).searchParams.has("newest");
  const page = await readNode("/coins", 1);
  if (!page) return refuse("The node cannot be reached right now.", 503);
  const { at: told, coins } = JSON.parse(page) as { at: number; coins: Launch[] };
  // The coins of such an answer still stand, but none of them is new any more, and nothing is known about the last minutes.
  const quiet = Date.now() - told > QUIET_MS;
  const at = quiet ? Date.now() : told;
  const clean = coins.map(([slot, made, late, mint, maker, pair, name, symbol, ...rest]): Launch => {
    const coin: Launch = [slot, made, late, mint, maker, pair, plain(name, 60) || mint.slice(0, 8), plain(symbol, 24) || "?", ...rest];
    return quiet ? idle(coin, told, at) : coin;
  });
  const late = clean.slice(0, 40).map((coin) => coin[2]).sort((a, b) => a - b);
  const older = clean.slice(NEWEST);
  const body: LaunchPage = {
    at,
    minute: clean.filter((coin) => coin[1] > at - 60_000).length,
    late: quiet ? 0 : (late[late.length >> 1] ?? 0),
    newest: clean.slice(0, few ? JUST_NOW : NEWEST),
    busiest: few ? [] : [...new Set([...older.toSorted(byActivity).slice(0, BUSIEST), ...older.toSorted(byCount).slice(0, MOST_NAMED)])],
  };
  return shared(body, few ? 1 : 2);
}
