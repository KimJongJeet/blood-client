import "server-only";
import { plain } from "./format";
import { idle, type Launch } from "./launch";
import { readMarket, readNode } from "./node";
import { inTime } from "./patience";

// The coins that were launched: those of pump.fun as our node read them out of the blocks (`node/coins.blood`), and those of the other
// launchpads as our price engine follows them (`svm/launchpads.blood`).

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

/** Coins as they stand at this moment. */
const shown = ({ at: told, coins }: Told, at: number) =>
  coins.map(([slot, made, late, mint, maker, pair, name, symbol, ...rest]): Launch =>
    idle([slot, made, late, mint, maker, pair && plain(pair, 44), plain(name, 60) || mint.slice(0, 8), plain(symbol, 24) || "?", ...rest], told, at));

/** All of them. `minute` counts those of the last sixty seconds, and `late` is the usual delay. Null if the node cannot be reached. */
export async function readLaunches(): Promise<{ at: number; minute: number; late: number; coins: Launch[] } | null> {
  const [page, others] = await Promise.all([readNode("/coins", 1), readPads().catch(() => pads)]);
  if (!page) return null;
  const told = JSON.parse(page) as Told;
  // The coins of a node that has gone quiet still stand, but none of them is new any more.
  const quiet = Date.now() - told.at > QUIET_MS;
  const at = quiet ? Date.now() : told.at;
  const ofPump = shown(told, at);
  const coins = [...ofPump, ...shown(others, at)];
  const late = ofPump.toSorted((a, b) => b[0] - a[0]).slice(0, 40).map((coin) => coin[2]).sort((a, b) => a - b);
  return { at, minute: coins.filter((coin) => coin[1] > at - 60_000).length, late: quiet ? 0 : (late[late.length >> 1] ?? 0), coins };
}
