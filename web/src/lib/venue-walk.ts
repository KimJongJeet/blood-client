// Three kinds of pools keep their money in steps along the price: Meteora's DLMM in bins, Raydium's CLMM and Orca between ticks.
// A swap walks from one step to the next until all that was paid is used up. This is that walk, with every rounding as the
// programs do it. No Solana library in here, as in pump.ts.

/** The part of a fee that grows with every step the price has gone from where it came to rest. */
export interface Swing {
  factor: number;
  /** What is left of the moves before that, in ten thousandths of a step, and the most that counts. */
  rest: number;
  most: number;
  /** The step where it came to rest. */
  from: number;
}

/** A bin: its number, how many b there are for an a in parts of 2^64, and the heaps that are sold in it one after another. */
export type Bin = [id: number, price: string, ...heaps: string[]];

/** Meteora's DLMM. Everything in a bin goes for one price, and the next bin has the next price. */
export interface Bins {
  /** The bin that has the price now, and how far the prices of two bins are apart, in hundredths of a percent. */
  at: number;
  width: number;
  /** The fixed part of the fee, in billionths. */
  base: number;
  swing: Swing;
  /** Whether the fee is taken in b even if b is what goes out. */
  inB: boolean;
  /** What a swap of a into b meets on its way, and one of b into a. */
  down: Bin[];
  up: Bin[];
}

/** A tick: its number, by how much the liquidity grows when the price rises past it, and what is for sale right there. */
export type Tick = [id: number, change: string, orders: string];

/** Raydium's CLMM, and Orca. Between two ticks the product of the two amounts stays the same, and at a tick the liquidity changes. */
export interface Ticks {
  at: number;
  /** So many ticks are one step for the fee, if it moves. */
  width: number;
  /** The root of how many b there are for an a, in parts of 2^64, and the liquidity around it. */
  root: string;
  liquidity: string;
  /** The fixed part of the fee, in millionths. */
  base: number;
  swing: Swing | null;
  /** What the fee is taken in: whatever comes in, always a, or always b. */
  takesIn: "paid" | "a" | "b";
  /** Orca has roots of its own for the ticks, and another way to pass over those where the fee stands still. */
  orca?: true;
  down: Tick[];
  up: Tick[];
}

/** What a swap used without the fee, what it found for that, and what of it is handed out. */
export interface Walked {
  net: bigint;
  gross: bigint;
  out: bigint;
  /** How often the program has to stop and reckon anew on the way. Each time is work that a transaction pays for. */
  turns: number;
}

const BINS_WHOLE = 1_000_000_000n;
const TICKS_WHOLE = 1_000_000n;
const Q64 = 1n << 64n;
const MOST = Q64 - 1n;
const up = (n: bigint, by: bigint) => (n + by - 1n) / by;

const moved = ({ rest, from, most }: Swing, at: number) => Math.min(rest + Math.abs(from - at) * 10_000, most);
const swung = ({ factor }: Swing, moves: number, width: number, by: bigint) => up(BigInt(factor) * (BigInt(moves) * BigInt(width)) ** 2n, by);

/** What a pool of bins takes while the price is in one of them, in billionths. Never more than a tenth. */
export function binFee({ base, swing, width }: Pick<Bins, "base" | "swing" | "width">, id: number): bigint {
  const all = BigInt(base) + swung(swing, moved(swing, id), width, 100_000_000_000n);
  return all < 100_000_000n ? all : 100_000_000n;
}

/** What a pool with ticks takes while the price is in one group of them, in millionths. */
export function tickFee({ base, swing, width }: Pick<Ticks, "base" | "swing" | "width">, group: number): bigint {
  if (!swing) return BigInt(base);
  const all = BigInt(base) + swung(swing, moved(swing, group), width, 10_000_000_000_000n);
  return all < 100_000n ? all : 100_000n;
}

/** Null if what is known of the pool does not reach that far. */
export function walkBins(pool: Bins, amount: bigint, forward: boolean): Walked | null {
  const ofPaid = !(pool.inB && forward);
  let [left, net, gross, out, turns] = [amount, 0n, 0n, 0n, 0];
  for (const [id, text, ...heaps] of forward ? pool.down : pool.up) {
    turns++;
    const [price, rate] = [BigInt(text), binFee(pool, id)];
    const start = ofPaid ? left - up(left * rate, BINS_WHOLE) : left;
    let [rest, got] = [start, 0n];
    for (const heap of heaps.map(BigInt)) {
      const cost = forward ? up(heap << 64n, price) : up(heap * price, Q64);
      if (rest < cost) {
        got += forward ? (rest * price) >> 64n : (rest << 64n) / price;
        rest = 0n;
        break;
      }
      got += heap;
      rest -= cost;
    }
    const used = start - rest;
    net += used;
    gross += got;
    out += ofPaid ? got : got - up(got * rate, BINS_WHOLE);
    left = rest === 0n ? 0n : left - used - (ofPaid ? up(used * rate, BINS_WHOLE - rate) : 0n);
    if (left === 0n) return { net, gross, out, turns };
  }
  return null;
}

/** The roots of 1 / 1.0001, of its square, of that one's square and so on, in parts of 2^64. */
const ROOTS = [
  0xfffcb933bd6fb800n, 0xfff97272373d4000n, 0xfff2e50f5f657000n, 0xffe5caca7e10f000n, 0xffcb9843d60f7000n, 0xff973b41fa98e800n, 0xff2ea16466c9b000n,
  0xfe5dee046a9a3800n, 0xfcbe86c7900bb000n, 0xf987a7253ac65800n, 0xf3392b0822bb6000n, 0xe7159475a2caf000n, 0xd097f3bdfd2f2000n, 0xa9f746462d9f8000n,
  0x70d869a156f31c00n, 0x31be135f97ed3200n, 0x9aa508b5b85a500n, 0x5d6af8dedc582cn, 0x2216e584f5fan,
];
/** Orca's: the roots of 1.0001, of its square and so on in parts of 2^96, and what one divided by each of them is in parts of 2^64. */
const ABOVE = [
  79232123823359799118286999567n, 79236085330515764027303304731n, 79244008939048815603706035061n, 79259858533276714757314932305n, 79291567232598584799939703904n,
  79355022692464371645785046466n, 79482085999252804386437311141n, 79736823300114093921829183326n, 80248749790819932309965073892n, 81282483887344747381513967011n,
  83390072131320151908154831281n, 87770609709833776024991924138n, 97234110755111693312479820773n, 119332217159966728226237229890n, 179736315981702064433883588727n,
  407748233172238350107850275304n, 2098478828474011932436660412517n, 55581415166113811149459800483533n, 38992368544603139932233054999993551n,
];
const BELOW = [
  18445821805675392311n, 18444899583751176498n, 18443055278223354162n, 18439367220385604838n, 18431993317065449817n, 18417254355718160513n, 18387811781193591352n,
  18329067761203520168n, 18212142134806087854n, 17980523815641551639n, 17526086738831147013n, 16651378430235024244n, 15030750278693429944n, 12247334978882834399n,
  8131365268884726200n, 3584323654723342297n, 696457651847595233n, 26294789957452057n, 37481735321082n,
];
export const LAST_TICK = 443_636;

/** The root of the price at a tick. */
export function rootAt(tick: number): bigint {
  const far = Math.abs(tick);
  const root = ROOTS.reduce((so, one, i) => ((far >> i) & 1 ? (so * one) >> 64n : so), Q64);
  return tick > 0 ? ((1n << 128n) - 1n) / root : root;
}

/** The same at Orca. */
export function orcaRootAt(tick: number): bigint {
  const far = Math.abs(tick);
  const all = (roots: bigint[], parts: bigint) => roots.reduce((so, one, i) => ((far >> i) & 1 ? (so * one) >> parts : so), 1n << parts);
  return tick < 0 ? all(BELOW, 64n) : all(ABOVE, 96n) >> 32n;
}

/** The tick where a step has to end because the fee is another one from there on. Null if nothing changes up to the next tick in use. */
function edgeOf({ width, swing, orca }: Ticks, group: number, liquidity: bigint, forward: boolean): number | null {
  if (!swing || liquidity === 0n) return null;
  const next = (forward ? group : group + 1) * width;
  if (!orca) return moved(swing, group) === swing.most ? null : next;
  // Far enough from where it came to rest the fee is at its most, and Orca goes over all that in one step.
  const [far, reach] = [group - swing.from, Math.ceil((swing.most - swing.rest) / 10_000)];
  if (swing.factor === 0 || (forward ? far < -reach : far > reach)) return null;
  return forward ? Math.min(group, swing.from + reach + 1) * width : Math.max(group + 1, swing.from - reach) * width;
}

interface Step extends Omit<Walked, "turns"> {
  /** Where the price is after it. */
  root: bigint;
  /** What it takes of the amount, the fee included. */
  used: bigint;
}

/** From one price towards another, as far as the amount goes. */
function stepTo(goal: bigint, now: bigint, liquidity: bigint, left: bigint, rate: bigint, ofPaid: boolean, forward: boolean): Step {
  const usable = ofPaid ? (left * (TICKS_WHOLE - rate)) / TICKS_WHOLE : left;
  const between = (to: bigint): [paid: bigint, got: bigint] => {
    const [low, high] = to < now ? [to, now] : [now, to];
    const area = liquidity * (high - low);
    return forward ? [up(area << 64n, low * high), area >> 64n] : [up(area, Q64), (area << 64n) / (low * high)];
  };
  let root = goal;
  let [net, gross] = between(goal);
  if (net > MOST || gross > MOST || usable < net) {
    const all = liquidity << 64n;
    root = usable === 0n ? now : forward ? up(all * now, all + usable * now) : now + (usable << 64n) / liquidity;
    [net, gross] = between(root);
  }
  // Short of the goal nothing of the amount is left: what the roundings leave over goes to the pool.
  if (ofPaid) return { root, used: root === goal ? net + up(net * rate, TICKS_WHOLE - rate) : left, net, gross, out: gross };
  return { root, used: root === goal ? net : left, net, gross, out: gross - up(gross * rate, TICKS_WHOLE) };
}

/** What is for sale at a tick goes for the price there, before the liquidity behind it is touched. */
function buyOrders(orders: bigint, root: bigint, left: bigint, rate: bigint, ofPaid: boolean, forward: boolean): Omit<Step, "root"> {
  const price = forward ? (root * root) >> 64n : up(root * root, Q64);
  let [used, net] = [left, ofPaid ? left - up(left * rate, TICKS_WHOLE) : left];
  let gross = forward ? (net * price) >> 64n : (net << 64n) / price;
  if (gross > orders) {
    gross = orders;
    net = forward ? up(gross << 64n, price) : up(gross * price, Q64);
    used = ofPaid ? net + up(net * rate, TICKS_WHOLE - rate) : net;
  }
  return { used, net, gross, out: ofPaid ? gross : gross - up(gross * rate, TICKS_WHOLE) };
}

/** Null if what is known of the pool does not reach that far. */
export function walkTicks(pool: Ticks, amount: bigint, forward: boolean): Walked | null {
  const { at, width } = pool;
  const rootOf = pool.orca ? orcaRootAt : rootAt;
  const ofPaid = pool.takesIn === "paid" || (pool.takesIn === "a") === forward;
  let [now, liquidity, left] = [BigInt(pool.root), BigInt(pool.liquidity), amount];
  const sum: Walked = { net: 0n, gross: 0n, out: 0n, turns: 0 };
  const take = ({ used, net, gross, out }: Omit<Step, "root">) => {
    left -= used;
    sum.net += net;
    sum.gross += gross;
    sum.out += out;
  };
  // The fee may grow with every group of ticks. Then a step ends at the edge of a group, unless there is nothing to gain.
  let group = Math.floor(at / width);
  for (const [tick, change, waiting] of forward ? pool.down : pool.up) {
    const goal = rootOf(tick);
    do {
      sum.turns++;
      const rate = tickFee(pool, group);
      const edge = edgeOf(pool, group, liquidity, forward) ?? tick;
      const stop = forward ? Math.max(edge, tick) : Math.min(edge, tick);
      const next = stop === tick ? goal : rootOf(stop);
      if (next !== now) {
        const step = stepTo(next, now, liquidity, left, rate, ofPaid, forward);
        take(step);
        now = step.root;
      }
      if (now === goal) {
        let orders = BigInt(waiting);
        if (left > 0n && orders > 0n) {
          const bought = buyOrders(orders, goal, left, rate, ofPaid, forward);
          take(bought);
          orders -= bought.gross;
        }
        if (orders === 0n) liquidity += forward ? -BigInt(change) : BigInt(change);
      }
      group = stop / width - (forward ? 1 : 0);
    } while (left > 0n && now !== goal);
    if (left === 0n) return sum;
  }
  return null;
}
