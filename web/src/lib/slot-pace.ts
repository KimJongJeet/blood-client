import "server-only";
import { list, number, record } from "./market-read";
import { rpc } from "./rpc";

// How long a slot takes. The chain has changed that before, so nobody here knows it by heart: our own node counts the slots of every
// minute, and all of its minutes together say it to a hundredth of a percent.

/** The node keeps twelve hours of them. */
const MINUTES = 720;
/** So long one measure is as good as the next, and after a failure it is asked again so soon. */
const [STANDS_MS, AGAIN_MS] = [600_000, 5_000];
/** Nobody waits longer for it. */
const PATIENCE_MS = 1_500;

/** Milliseconds from one slot to the next. Null if there is not a whole hour to tell it by. */
function paceOf(minutes: unknown): number | null {
  let [slots, seconds] = [0, 0];
  for (const { numSlots, samplePeriodSecs } of list(minutes).map(record)) {
    const [some, long] = [number(numSlots, 1, 1e6), number(samplePeriodSecs, 1, 3_600)];
    if (some && long) [slots, seconds] = [slots + some, seconds + long];
  }
  return seconds < 3_600 ? null : (seconds * 1000) / slots;
}

let [last, until]: [number | null, number] = [null, 0];
let asked: Promise<number | null> | null = null;

async function measure(): Promise<number | null> {
  const pace = await rpc<unknown>("getRecentPerformanceSamples", MINUTES).then(paceOf).catch(() => null);
  [last, until, asked] = [pace ?? last, Date.now() + (pace ? STANDS_MS : AGAIN_MS), null];
  return last;
}

/** How many milliseconds a slot takes, as our node has counted it over the last hours. Whoever has a measure already does not wait for the
 *  next one. Null if nobody can tell. */
export async function slotPace(): Promise<number | null> {
  if (Date.now() >= until) asked ??= measure();
  return last ?? (asked && Promise.race([asked, new Promise<null>((resolve) => setTimeout(resolve, PATIENCE_MS, null))]));
}
