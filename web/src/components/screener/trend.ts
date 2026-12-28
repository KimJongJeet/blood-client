// The way a coin's price took over the last day, as far as the four changes tell it that every row knows. No clock and no
// browser in here, so the tests can run it.

/** The drawing, in its own pixels: seven columns for each stretch, and the one they end in. */
export const [WIDE, TALL] = [29, 11];

/** The stretches that end now, and their length in minutes, the longest first. */
const STRETCHES = [["24h", 1_440], ["6h", 360], ["1h", 60], ["5m", 5]] as const;
/** What moved less than about two percent in all does not fill the drawing. */
const CALM = 0.02;

type Known = Record<(typeof STRETCHES)[number][0] | "made", number | null>;

/** For each column the row that the price stands in, 0 at the foot, and by how many percent it changed from the first to the
 *  last. All stretches are drawn equally wide. Null if there is only one: a straight line says no more than its figure. */
export function trend(coin: Known, now: number): { rows: number[]; change: number } | null {
  const minutes = coin.made === null ? Infinity : (now - coin.made) / 60_000;
  // Once a stretch is longer than the coin is old, all the longer ones say the same again.
  const lived = STRETCHES.filter((_, i) => minutes > (STRETCHES[i + 1]?.[1] ?? -Infinity));
  const first = lived.findIndex(([stretch]) => coin[stretch] !== null);
  const known = first < 0 ? [] : lived.slice(first);
  if (known.length < 2) return null;

  // Where it stood when each stretch began, seen from now, so that half as much is as far down as twice as much is up. Without
  // a trade in a stretch the price stood still.
  const stood = [...known.map(([stretch]) => -Math.log1p(Math.max(coin[stretch] ?? 0, -99.99) / 100)), 0];
  const [low, high] = [Math.min(...stood), Math.max(...stood)];
  const room = Math.max(high - low, CALM);
  const foot = (low + high - room) / 2;
  const rows = Array.from({ length: WIDE }, (_, x) => {
    const at = (x / (WIDE - 1)) * (stood.length - 1);
    const from = Math.min(Math.floor(at), stood.length - 2);
    return Math.round(((stood[from] + (stood[from + 1] - stood[from]) * (at - from) - foot) / room) * (TALL - 1));
  });
  return { rows, change: coin[known[0][0]]! };
}
