// What `/api/coins` hands out.

/** A coin: the slot of its block, when that one was made and how many milliseconds later we had read it, the coin's address,
 *  who made it, what it trades against as far as the transaction says, its name and symbol, how many transactions named it
 *  since, how many of them came in each of the last bars of three seconds, for two minutes at most, and how many wallets
 *  signed them. */
export type Launch = [slot: number, made: number, late: number, mint: string, maker: string, pair: string | null, name: string, symbol: string, named: number, bars: number[], signers?: number];
/** The node counts so many wallets for one coin. This number stands for itself and for every higher one. */
export const SIGNERS_MOST = 5_000;
/** `busiest` are older than the `newest`. `minute` counts the coins of the last sixty seconds, `late` is the usual delay. */
export type LaunchPage = { at: number; minute: number; late: number; newest: Launch[]; busiest: Launch[] };

const recent = ({ 9: bars }: Launch) => bars.reduce((sum, n) => sum + n, 0);
/** The most transactions in the last two minutes first. */
export const byActivity = (a: Launch, b: Launch) => recent(b) - recent(a) || b[8] - a[8];
/** The most transactions of all times first. */
export const byCount = (a: Launch, b: Launch) => b[8] - a[8];

const [BAR_MS, BARS] = [3_000, 40];
/** A coin that nothing was heard of between two moments: its bars move on. */
export function idle(coin: Launch, from: number, to: number): Launch {
  const passed = Math.floor(to / BAR_MS) - Math.floor(from / BAR_MS);
  if (passed <= 0 || !coin[9].length) return coin;
  const bars = [...coin[9], ...Array<number>(Math.min(passed, BARS)).fill(0)].slice(-BARS);
  const first = bars.findIndex((n) => n > 0);
  return coin.with(9, first < 0 ? [] : bars.slice(first)) as Launch;
}
