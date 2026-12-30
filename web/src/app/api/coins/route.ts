import { plain } from "@/lib/format";
import { byActivity, byCount, idle, type Launch, type LaunchPage } from "@/lib/launch";
import { readMarket, readNode } from "@/lib/node";
import { inTime } from "@/lib/patience";
import { refuse, shared } from "@/lib/rpc";

export const dynamic = "force-dynamic";
export const preferredRegion = ["fra1", "cdg1", "lhr1"];

/** Of all the coins of pump.fun that the node hands out everybody gets this many: the newest, and of the older ones those with
 *  the most transactions lately and ever. Of the other launchpads the engine has made that choice itself. */
const NEWEST = 100;
const BUSIEST = 60;
const MOST_NAMED = 20;
/** Whoever has them already and asks every second for the `?newest` gets no more than this. */
const JUST_NOW = 12;
/** An answer older than this is the last one of a node that has gone quiet. */
const QUIET_MS = 15_000;
/** Nobody waits longer than this for the coins of the other launchpads. */
const PADS_MS = 700;

/** Coins, and when they were told of. */
type Told = { at: number; coins: Launch[] };
/** What the engine said last about the other launchpads. It stands while the engine is away. */
let pads: Told = { at: 0, coins: [] };

async function readPads(): Promise<Told> {
  const page = await inTime(readMarket("/market/pads", 2), PADS_MS, null);
  if (page) {
    const { at, coins } = JSON.parse(page) as Told;
    if (Array.isArray(coins)) pads = { at: at * 1000, coins };
  }
  return pads;
}

/** Coins as they stand at this moment. If they were told of long before it, nothing is known about their last minutes. */
const shown = ({ at: told, coins }: Told, at: number) =>
  coins.map(([slot, made, late, mint, maker, pair, name, symbol, ...rest]): Launch => {
    const coin: Launch = [slot, made, late, mint, maker, pair && plain(pair, 44), plain(name, 60) || mint.slice(0, 8), plain(symbol, 24) || "?", ...rest];
    return at - told > QUIET_MS ? idle(coin, told, at) : coin;
  });

export async function GET(request: Request) {
  const few = new URL(request.url).searchParams.has("newest");
  const [page, others] = await Promise.all([readNode("/coins", 1), readPads().catch(() => pads)]);
  if (!page) return refuse("The node cannot be reached right now.", 503);
  const told = JSON.parse(page) as Told;
  // The coins of a node that has gone quiet still stand, but none of them is new any more.
  const quiet = Date.now() - told.at > QUIET_MS;
  const at = quiet ? Date.now() : told.at;
  const ofPump = shown(told, at);
  const coins = [...ofPump, ...shown(others, at)].sort((a, b) => b[0] - a[0]);
  const late = ofPump.slice(0, 40).map((coin) => coin[2]).sort((a, b) => a - b);
  const [older, chosen] = [coins.slice(NEWEST).filter((coin) => !coin[11]), coins.slice(NEWEST).filter((coin) => coin[11])];
  const body: LaunchPage = {
    at,
    minute: coins.filter((coin) => coin[1] > at - 60_000).length,
    late: quiet ? 0 : (late[late.length >> 1] ?? 0),
    newest: coins.slice(0, few ? JUST_NOW : NEWEST),
    busiest: few ? [] : [...new Set([...older.toSorted(byActivity).slice(0, BUSIEST), ...older.toSorted(byCount).slice(0, MOST_NAMED), ...chosen])],
  };
  return shared(body, few ? 1 : 2);
}
