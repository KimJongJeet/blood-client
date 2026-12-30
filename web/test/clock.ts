// How long something takes, by a clock of its own.
//
// The clock stands still while anything is left to do, and then jumps to the next moment that somebody waits for. So a wait is as
// long as the code says, to the millisecond, and not longer on a machine that has much else to do. A wait that the code should
// not have is as long as it would be for a visitor, and no limit has to leave room for a slow machine.
//
// What is only computed takes no time on this clock. It is counted by itself, in the time that the processor spends on it: that
// does not grow while others want the processor too.

/** A second of nothing but computing is no answer to a click. The answers that are measured here need a quarter of it at most. */
const MOST_COMPUTED_MS = 1_000;
/** If nothing has moved for so long, in real time, nothing will. */
const STUCK_MS = 30_000;

const breath = () => new Promise<void>((resolve) => void setImmediate(resolve));
/** A file is being read, or something was put off until the next turn. */
const busy = () => process.getActiveResourcesInfo().some((what) => what === "Immediate" || what.startsWith("FSReq"));

type Waiting = { at: number; go: () => void };

/**
 * What comes of this work, and how many milliseconds somebody waits for it. All that it begins goes by the same clock:
 * `setTimeout`, `AbortSignal.timeout`, `Date.now` and `performance.now`. Afterwards it is as late as it was before. One work at a
 * time. `also` says whether something is still being done that Node knows nothing of, such as a drawing in a thread of its own.
 */
export async function took<T>(work: () => Promise<T>, also: () => boolean = () => false): Promise<[T, number]> {
  const real = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout, date: Date.now, now: performance.now, timeout: AbortSignal.timeout };
  const [day, start] = [Date.now(), performance.now()];
  const waiting = new Map<object, Waiting>();
  let [passed, over] = [0, false];

  const wait = (go: (...rest: unknown[]) => void, ms = 0, ...rest: unknown[]) => {
    const timer = { ref: () => timer, unref: () => timer, hasRef: () => true };
    waiting.set(timer, { at: passed + Math.max(1, ms), go: () => go(...rest) });
    return timer;
  };
  Object.assign(globalThis, { setTimeout: wait, clearTimeout: (timer: object) => void waiting.delete(timer) });
  Date.now = () => day + passed;
  performance.now = () => start + passed;
  AbortSignal.timeout = (ms) => {
    const ends = new AbortController();
    wait(() => ends.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError")), ms);
    return ends.signal;
  };

  const before = process.cpuUsage();
  try {
    const done = work().finally(() => (over = true));
    done.catch(() => undefined);
    let moved = real.now.call(performance);
    while (true) {
      await breath();
      if (over) break;
      let next: [object, Waiting] | undefined;
      // Of two that are due at the same moment the one that has waited longer comes first.
      if (!busy() && !also()) for (const one of waiting) if (!next || one[1].at < next[1].at) next = one;
      if (next) {
        waiting.delete(next[0]);
        passed = next[1].at;
        moved = real.now.call(performance);
        next[1].go();
      } else if (real.now.call(performance) - moved > STUCK_MS) {
        throw new Error("it is not over, and there is nothing any more that it could wait for");
      }
    }
    const result = await done;
    const { user, system } = process.cpuUsage(before);
    const computed = Math.round((user + system) / 1_000);
    if (computed > MOST_COMPUTED_MS) throw new Error(`the processor was busy with it for ${computed} ms`);
    return [result, passed];
  } finally {
    Object.assign(globalThis, { setTimeout: real.setTimeout, clearTimeout: real.clearTimeout });
    [Date.now, performance.now, AbortSignal.timeout] = [real.date, real.now, real.timeout];
  }
}
