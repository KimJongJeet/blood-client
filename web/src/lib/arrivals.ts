// When every piece of the newest blocks came in. Our node writes it down to the microsecond (`/v1/physics`), and a picture
// plays it again a moment later, in the same order and at the same pace.

export const ARRIVALS_URL = "https://rpc.bloodclient.app/v1/physics";

/** A set of shreds: any 32 of its 64 are enough, and `coding` of those that came are the ones that mend a gap. Times are
 *  seconds on the clock of the node, and `shred` is the last one of the block's own shreds that came in for it. */
export type Batch = { index: number; from: number; to: number; pieces: number; coding: number; mended: number; transactions: number; shred: number };
/** A block on its way through the node. What has not happened yet is null. */
export type Arrival = { slot: number; leader: string; sets: Batch[]; first: number | null; whole: number | null; checked: number | null; done: number | null; kept: number | null; transactions: number };

type Raw = Record<string, unknown>;
const list = (value: unknown): Raw[] => (Array.isArray(value) ? value.filter((one): one is Raw => typeof one === "object" && one !== null) : []);
const number = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null);

/** The blocks in an answer of the node, oldest first. */
export function readArrivals(raw: unknown): Arrival[] {
  const arrivals: Arrival[] = [];
  for (const block of list((raw as Raw | null)?.slots)) {
    const [slot, born] = [number(block.slot), number(block.born_ns)];
    if (!slot || born === null) continue;
    // A time in an answer counts from the birth of the slot.
    const when = (us: unknown) => (number(us) ? born / 1e9 + (us as number) / 1e6 : null);
    const sets = list(block.sets).flatMap((set): Batch[] => {
      const [from, to] = [when(set.first_shred_us), when(set.close_us)];
      if (from === null || to === null) return [];
      const index = number(set.set_idx) ?? 0;
      const pieces = (number(set.turbine_count) ?? 0) + (number(set.repair_count) ?? 0);
      return [{ index, from, to, pieces, coding: Math.min(number(set.coding_count) ?? 0, pieces), mended: number(set.fec_recovered_count) ?? 0, transactions: number(set.tx_count) ?? 0, shred: index * 32 + 31 - Math.clz32(((number(set.data_mask) ?? 0) & ~(number(set.fec_mask) ?? 0)) || 1) }];
    });
    const passed = block.phase === "passed";
    arrivals.push({
      slot,
      leader: typeof block.leader === "string" ? block.leader : "",
      sets: sets.sort((a, b) => a.from - b.from),
      first: sets.length ? Math.min(...sets.map(({ from }) => from)) : null,
      whole: passed && sets.length ? Math.max(...sets.map(({ to }) => to)) : null,
      checked: passed ? when(block.verify_end_us) : null,
      done: passed ? when(block.confirm_us) : null,
      kept: passed ? when(block.bshm_pub_us) : null,
      transactions: number(block.tx_count) ?? 0,
    });
  }
  return arrivals.sort((a, b) => a.slot - b.slot);
}

/** Shreds that come in a second, over all the whole blocks of an answer. */
export function pace(arrivals: Arrival[]): number | null {
  const whole = arrivals.filter(({ whole, first }) => whole !== null && first !== null);
  const long = whole.length > 3 ? whole.at(-1)!.first! - whole[0].first! : 0;
  if (!(long > 0)) return null;
  return Math.round(whole.slice(0, -1).flatMap(({ sets }) => sets).reduce((all, { pieces }) => all + pieces, 0) / long);
}

/** Puts the times of the node on the clock of the page, always `behind` seconds late, so that what comes next is known. */
export class Echo {
  private shift: number | null = null;
  private readonly behind: number;

  constructor(behind: number) {
    this.behind = behind;
  }

  /** `now` is the clock of the page as the answer came in. */
  hear(arrivals: Arrival[], now: number) {
    const newest = Math.max(...arrivals.flatMap(({ sets, kept }) => [kept ?? 0, sets.at(-1)?.to ?? 0]));
    if (!(newest > 0)) return;
    const shift = now + this.behind - newest;
    // Answers come at an uneven pace, and the picture must not stumble with them.
    this.shift = this.shift === null || Math.abs(shift - this.shift) > 2 ? shift : this.shift + (shift - this.shift) * 0.08;
  }

  /** The moment on the page's clock at which this is shown. */
  at(time: number): number {
    return time + (this.shift ?? Infinity);
  }
}
