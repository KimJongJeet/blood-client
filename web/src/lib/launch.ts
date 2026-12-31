// What `/api/coins` hands out.

/** A coin: the slot of its block, when that one was made and how many milliseconds later we had read it, the coin's address,
 *  who made it, what it trades against as far as the transaction says, its name and symbol, how many transactions named it
 *  since, how many of them came in each of the last bars of three seconds, for two minutes at most, how many wallets signed
 *  them, and its launchpad, by its place in `PADS`. One that is older than our price engine has the slot and the time 0. */
export type Launch = [slot: number, made: number, late: number, mint: string, maker: string, pair: string | null, name: string, symbol: string, named: number, bars: number[], signers?: number, pad?: number];
/** The launchpads whose coins we follow, in the order of the price engine's numbers for them. */
export const PADS = ["pump.fun", "Meteora DBC", "Raydium LaunchLab"] as const;
/** The node counts so many wallets for one coin. This number stands for itself and for every higher one. */
export const SIGNERS_MOST = 5_000;
/** `busiest` are older than the `newest`. `minute` counts the coins of the last sixty seconds, `late` is the usual delay. */
export type LaunchPage = { at: number; minute: number; late: number; newest: Launch[]; busiest: Launch[] };
/** What a browser has heard so far: all the coins, newest first, and which of them `came` since it looks. `got` is when it heard
 *  what the node wrote `at`, by its own clock, and `told` when the node wrote the last page with all of the coins. */
export type Launches = Pick<LaunchPage, "at" | "minute" | "late"> & { got: number; told: number; coins: Launch[]; came: Set<string> };

const recent = ({ 9: bars }: Launch) => bars.reduce((sum, n) => sum + n, 0);
/** The most transactions in the last two minutes first. */
export const byActivity = (a: Launch, b: Launch) => recent(b) - recent(a) || b[8] - a[8];
/** The most transactions of all times first. */
export const byCount = (a: Launch, b: Launch) => b[8] - a[8];

/** So long is a bar, and so many of them a coin has at most. */
export const [BAR_MS, BARS] = [3_000, 40];
/** A coin that nothing was heard of between two moments: its bars move on. */
export function idle(coin: Launch, from: number, to: number): Launch {
  const passed = Math.floor(to / BAR_MS) - Math.floor(from / BAR_MS);
  if (passed <= 0 || !coin[9].length) return coin;
  const bars = [...coin[9], ...Array<number>(Math.min(passed, BARS)).fill(0)].slice(-BARS);
  const first = bars.findIndex((n) => n > 0);
  return coin.with(9, first < 0 ? [] : bars.slice(first)) as Launch;
}

/** A browser keeps so many, or as many as the last page with all of the coins had, if those are more. */
export const KEPT = 600;

/** One more page, laid over what is there. Without `all` it tells of the newest coins and says nothing about the others. The
 *  pages come out of a cache, so one may be older than the last: that takes nothing back. */
export function joinLaunches(had: Launches | null, page: LaunchPage, all: boolean, got: number): Launches {
  const mine = new Map(had?.coins.map((coin) => [coin[3], coin]));
  const told = new Map([...page.newest, ...page.busiest].map((coin) => [coin[3], coin[8] < (mine.get(coin[3])?.[8] ?? 0) ? mine.get(coin[3])! : coin]));
  // Our node tells of the coins of pump.fun, and the price engine of the others. Either may be a moment behind the other.
  const newest = (pad: boolean) => page.newest.find((coin) => !!coin[11] === pad)?.[0];
  const [ofPump, ofOthers, oldest] = [newest(false), newest(true), page.newest.at(-1)?.[0] ?? Infinity];
  const rest = (had?.coins ?? []).flatMap((coin) => {
    if (told.has(coin[3])) return [];
    const last = coin[11] ? ofOthers : ofPump;
    if (last !== undefined && coin[0] > last) return [coin];
    // What is as new as the page's own list and not on it was in a block that the network went on without.
    if (last !== undefined && coin[0] >= oldest) return [];
    // What fell off the page of all coins is not among the busy ones any more.
    return [all ? idle(coin, had!.told, page.at) : coin];
  });
  // The ones that are cut off are no longer on any page, so it has to be a page with all of the coins.
  const coins = [...told.values(), ...(all ? rest.slice(0, Math.max(KEPT - told.size, 0)) : rest)].sort((a, b) => b[0] - a[0]);
  return {
    ...(had && had.at > page.at ? had : { at: page.at, minute: page.minute, late: page.late, got }),
    told: all || !had ? page.at : had.told,
    coins,
    came: new Set(had ? coins.map(([, , , mint]) => mint).filter((mint) => had.came.has(mint) || !mine.has(mint)) : []),
  };
}
