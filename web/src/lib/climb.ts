// The night of /roadmap: a road climbs from the harbour up to the castle, with a lantern for every step (`lib/lanterns.ts`).
// What is done burns, what is being built flickers, the rest is dark, and a coach stands where we are. The front page shows
// the same road as a strip.

import { bank } from "./clouds";
import { HERE, STEPS } from "./lanterns";
import type { Place, Show } from "./panorama";
import { CLEAR, drawn, Field, mix, noise, wavy } from "./pixels";
import { moon } from "./scenery";

type Spot = readonly [x: number, y: number];
type Lantern = { step: number; x: number; y: number; size: 0 | 1 | 2 };
/** The bends of the road from the harbour to the gate and the lanterns along it, so that the page can write the names beside
 *  them without asking the picture. Down it is a part of the free room, across it a part of the room as well on a phone, and
 *  of the whole picture where that is wide. */
export type Way = { bends: Spot[]; lanterns: Lantern[] };

/** The road as a line through its bends, `FINE` pieces between two of them. */
const FINE = 160;
function trace(bends: readonly Spot[]): Spot[] {
  const line: Spot[] = [];
  for (let i = 0; i + 1 < bends.length; i++) {
    const [a, b, c, d] = [bends[Math.max(i - 1, 0)], bends[i], bends[i + 1], bends[Math.min(i + 2, bends.length - 1)]];
    for (let k = 0; k < FINE; k++) {
      const t = k / FINE;
      const at = (n: 0 | 1) => 0.5 * (2 * b[n] + (c[n] - a[n]) * t + (2 * a[n] - 5 * b[n] + 4 * c[n] - d[n]) * t * t + (3 * b[n] - a[n] - 3 * c[n] + d[n]) * t ** 3);
      line.push([at(0), at(1)]);
    }
  }
  line.push(bends[bends.length - 1]);
  return line;
}

/** Three rows up a mountain, for a wide picture. Every lantern stands on its row, `x` along it. */
function wide(): Way {
  const bends: Spot[] = [[0.139, 0.945], [0.25, 0.925], [0.44, 0.945], [0.635, 0.905], [0.833, 0.92], [0.957, 0.83], [0.876, 0.725], [0.716, 0.69], [0.556, 0.715], [0.406, 0.66], [0.347, 0.57], [0.42, 0.495], [0.545, 0.468], [0.7, 0.45], [0.845, 0.4]];
  const line = trace(bends);
  const rows: [from: number, to: number, size: 0 | 1 | 2, at: number[]][] = [[0, 5, 2, [0.23, 0.38, 0.53, 0.68, 0.828]], [5, 10, 1, [0.882, 0.776, 0.67, 0.455]], [10, 14, 0, [0.402, 0.51, 0.615, 0.715]]];
  const lanterns = rows.flatMap(([from, to, size, at]) =>
    at.map((x) => {
      const row = line.slice(from * FINE, to * FINE + 1);
      const near = row.reduce((best, spot) => (Math.abs(spot[0] - x) < Math.abs(best[0] - x) ? spot : best));
      return { x, y: near[1], size };
    }),
  );
  return { bends, lanterns: lanterns.map((lantern, step) => ({ ...lantern, step })) };
}

/** Seven rows with two lanterns each, for a high and narrow one. */
function tall(): Way {
  const [first, pitch, ends] = [0.815, 0.1087, [0.98, 0.02, 1.0, 0.0, 0.97, 0.04]];
  const bends: Spot[] = [[0.1, 0.924]];
  const lanterns: Lantern[] = [];
  for (let step = 0; step < STEPS.length; step++) {
    const row = step >> 1;
    const [left, y] = [(row + step) % 2 === 0, first - pitch * row];
    // The coach needs its room before the lantern where we are.
    const x = row !== HERE >> 1 || HERE % 2 ? (left ? 0.27 : 0.74) : step === HERE ? 0.5 : 0.87;
    if (step % 2 === 0) bends.push([left ? 0.21 : 0.8, y + 0.002]);
    else bends.push([left ? 0.2 : 0.81, y - 0.004], [ends[row], y - pitch / 2]);
    lanterns.push({ step, x, y, size: 2 });
  }
  bends.push([0.66, 0.151]);
  return { bends, lanterns };
}

/** The strip of the front page: one row from edge to edge, and on a phone only the part of it around the coach. */
function strip(from: number, to: number, size: 0 | 1 | 2): Way {
  const bends: Spot[] = [[-0.02, 0.7], [0.2, 0.68], [0.5, 0.7], [0.78, 0.66], [0.93, 0.6]];
  const line = trace(bends);
  const lanterns = STEPS.slice(from, to).map((_, i): Lantern => {
    const x = 0.12 + (0.7 * i) / (to - from - 1);
    return { step: from + i, x, y: line.find((spot) => spot[0] >= x)![1], size };
  });
  return { bends, lanterns };
}

export const WAYS = { wide: wide(), tall: tall() };
export const STRIPS = { wide: strip(0, STEPS.length, 1), tall: strip(HERE - 2, HERE + 2, 2) };

const LAMPS = [
  `
..1..
.611.
5ggg1
5ggg1
.611.
..61.
..61.
..61.
..61.
..61.
.6111`,
  `
..1..
.611.
61111
5ggg1
5ggg1
51111
..61.
..61.
..61.
..61.
..61.
..61.
..61.
.6111`,
  `
...1...
..611..
.61111.
6111111
.5ggg1.
.5ggg1.
.5ggg1.
.51111.
..611..
...61..
...61..
...61..
...61..
...61..
...61..
...61..
..6111.
.611111`,
].map((art) => art.trim().split("\n"));
/** How far the light of a lantern reaches. */
const REACH = [9, 12, 15];

type Post = Lantern & { left: number; top: number; panes: Spot[]; along: number; light: { at: Uint32Array; full: Uint8Array; low: Uint8Array } };
type Looks = { rides: Field[]; stands: Field[] };

export class Road implements Show {
  glow = 3;
  stale = false;
  drops = 0;
  /** The step whose lantern the pointer is on. */
  touched = -1;
  /** Without the ride at the start. */
  calm = false;
  private road: Spot[] = [];
  /** Where the lanterns stand. */
  private spots: Spot[] = [];
  private posts: Post[] = [];
  private panes: [x: number, y: number, high: number][] = [];
  private stand = 0;
  private began = -1;
  private sea = { top: 0, right: 0 };
  /** Where the water can be seen, with its ink plus one. */
  private wet = new Uint8Array(0);
  private ship = { x: 0, y: 0 };
  private flags: Field[] = [];
  private coach!: { on: Looks; back: Looks };

  constructor(private readonly ways: { wide: Way; tall: Way } = WAYS) {}

  build(still: Field, { room, phone }: Place) {
    const way = phone ? this.ways.tall : this.ways.wide;
    const to = ([x, y]: Spot): Spot => [phone ? room.left + x * (room.right - room.left) : x * still.width, room.top + y * (room.bottom - room.top)];
    const line = trace(way.bends).map(to);
    // One place for every pixel of the way, so that the coach drives at an even pace.
    this.road = [line[0]];
    for (const [x, y] of line) {
      const [px, py] = this.road[this.road.length - 1];
      if (Math.hypot(x - px, y - py) >= 1) this.road.push([x, y]);
    }
    this.spots = way.lanterns.map(({ x, y }) => to([x, y]));
    const gate = to(way.bends[way.bends.length - 1]);
    const pier = to(way.bends[0]);

    // Behind everything: the sky over the sea, the moon behind the castle, clouds.
    const horizon = Math.round(phone ? gate[1] + 16 : pier[1] - 30);
    for (let y = 0; y < horizon + (phone ? 60 : 0); y++) for (let x = 0; x < still.width; x++) still.dot(x, y, mix(0.15 + 5.6 * Math.min(y / horizon, 1) ** 2.7, x, y));
    const r = phone ? 23 : 27;
    moon(still, Math.round(gate[0] + (phone ? 4 : 2)), Math.round(gate[1] - r - 1), r);
    bank(still, gate[0] - 92, gate[0] - 18, Math.round(gate[1]) + 12, 24, 11, [7, 6, 5, 4]);
    bank(still, gate[0] + 14, still.width + 12, Math.round(gate[1]) + 14, 30, 41, [7, 6, 5, 4]);
    if (!phone) this.water(still, horizon, Math.round(pier[0] + 70));

    this.castle(still, Math.round(gate[0] - 33), Math.round(gate[1]) + 1);
    this.hillsides(still, phone);
    if (phone) this.water(still, Math.round(pier[1]) + 4, still.width);

    this.ship = { x: Math.round(phone ? pier[0] + 26 : pier[0] - 41), y: Math.round(pier[1]) + (phone ? 14 : 1) };
    this.pier(still, Math.round(pier[0]), Math.round(pier[1]), phone);
    this.lamps(still, way, to);
    for (let i = 0; i < this.wet.length; i++) if (this.wet[i] && still.at[i] !== this.wet[i] - 1) this.wet[i] = 0;
    this.flags = [0, 1].map(moored);
    const on = { rides: [0, 1].map((beat) => coach(beat, false)), stands: [0, 1].map((beat) => coach(beat, true)) };
    this.coach = { on, back: { rides: on.rides.map(turned), stands: on.stands.map(turned) } };
  }

  /** Every stretch of the road that runs one way lies on a hill of its own. The far ones come first. */
  private hillsides(still: Field, phone: boolean) {
    const { road } = this;
    const { width, height } = still;
    const turns = [0];
    for (let i = 2; i < road.length - 1; i++) if (Math.sign(road[i + 1][0] - road[i][0]) !== Math.sign(road[i][0] - road[i - 1][0]) && i - turns[turns.length - 1] > 12) turns.push(i);
    turns.push(road.length - 1);
    const many = turns.length - 1;
    for (let n = many - 1; n >= 0; n--) {
      const [low, up] = [turns[n], turns[n + 1]];
      const right = road[up][0] > road[low][0];
      const far = many > 1 ? n / (many - 1) : 0;
      const crest = new Float32Array(width).fill(height);
      for (let i = low; i < up; i++) {
        const [[x0, y0], [x1, y1]] = [road[i], road[i + 1]];
        for (let k = 0; k <= 6; k++) {
          const x = Math.round(x0 + ((x1 - x0) * k) / 6);
          if (x >= 0 && x < width) crest[x] = Math.min(crest[x], y0 + ((y1 - y0) * k) / 6);
        }
      }
      // Beside the two ends the hill falls away, but the last one carries the castle to the edge of the picture.
      for (const end of [low, up]) {
        const side = (end === up) === right ? 1 : -1;
        const [x0, y0] = road[end];
        const steep = n === 0 && end === low ? 0.5 : !phone && side < 0 ? 1.7 : 0.55;
        for (let x = Math.round(x0) + side, k = 1; x >= 0 && x < width; x += side, k++) {
          crest[x] = end === up && n === many - 1 ? y0 + 1 + 2 * wavy(x / 9, 5) + Math.max(k - 46, 0) * 0.25 : y0 + k * steep + 3 * wavy(x / 5, 31 + n) * Math.min(k / 6, 1);
        }
      }
      const tone = 1.1 + 1.5 * far;
      for (let x = 0; x < width; x++) {
        const top = Math.round(crest[x]);
        if (top >= height) continue;
        // Haze over what lies behind sets the hill off from it.
        for (let k = 1; k < 9; k++) {
          const at = (top - k) * width + x;
          if (top - k > 0 && still.at[at] < 4 && still.at[at] > 0) still.at[at] = mix(still.at[at] + 1.7 * (1 - k / 9), x, top - k);
        }
        for (let y = Math.max(top, 0); y < height; y++) {
          const down = y - top;
          const crack = noise(((x + (y >> 1)) >> 2) * 31 + (y >> 2) * 977 + n) > 0.86 ? 0.8 : 0;
          still.dot(x, y, down === 0 ? 4 + Math.round(far) : mix(Math.max(tone + 1.7 * Math.exp(-down / 5) + crack - down * 0.006, 0.6), x, y, 0.8));
        }
      }
      this.grove(still, crest, n, Math.round(9 + 6 * (1 - far)));
      this.pave(still, low, up, phone ? 5 : 3 + Math.round((1 - far) * 2));
    }
  }

  /** Firs behind the road, where no lantern stands. */
  private grove(still: Field, crest: Float32Array, n: number, high: number) {
    for (let x = 6 + Math.floor(noise(n * 17) * 9), k = 0; x < still.width - 5; x += 5 + Math.floor(noise(n * 31 + k * 7) ** 2 * 34), k++) {
      const foot = Math.round(crest[x]);
      if (foot >= still.height - 4 || (n === 0 && x < this.road[0][0] + 8) || this.spots.some(([lx, ly]) => Math.abs(lx - x) < 9 && Math.abs(ly - foot) < 12)) continue;
      const tall = Math.round(high * (0.65 + 0.5 * noise(n * 41 + k)));
      for (let y = 0; y < tall; y++) {
        const half = Math.round((((y % 4) + 1) / 4) * (0.6 + (y / tall) * 2.4));
        still.rect(x - half, foot - tall + y, half * 2 + 1, 1, 0);
        if (half > 0) still.dot(x - half, foot - tall + y, 4);
      }
      still.rect(x, foot - 1, 1, 3, 0);
    }
  }

  /** The road itself: a lit edge, stones, and a dark wall that holds it. */
  private pave(still: Field, from: number, to: number, thick: number) {
    const { width, height } = still;
    const lies = new Uint8Array(width * height);
    for (let i = from; i <= to; i++) {
      const [x, y] = this.road[i];
      for (let dy = 0; dy < thick; dy++) for (let dx = -2; dx <= 2; dx++) {
        const [px, py] = [Math.round(x + dx), Math.round(y + dy)];
        if ((Math.abs(dx) < 2 || (dy > 0 && dy < thick - 1)) && px >= 0 && px < width && py >= 0 && py < height) lies[py * width + px] = 1;
      }
    }
    for (let y = 1; y < height - 3; y++) {
      for (let x = 0; x < width; x++) {
        if (!lies[y * width + x]) continue;
        const [above, below] = [lies[(y - 1) * width + x], lies[(y + 1) * width + x]];
        still.dot(x, y, !above ? 7 : !below ? (noise(x * 7 + y * 131) > 0.35 ? 6 : 4) : noise((x >> 1) * 13 + y * 57) > 0.8 ? 6 : 5);
        if (!below) for (let k = 1; k < 3; k++) still.dot(x, y + k, k === 1 ? 0 : 1);
      }
    }
  }

  private water(still: Field, top: number, right: number) {
    this.sea = { top, right };
    this.wet = new Uint8Array(still.at.length);
    const deep = still.height - top;
    for (let y = top; y < still.height; y++) {
      for (let x = 0; x < Math.min(right, still.width); x++) {
        const ink = y === top ? 9 : mix(7 - 5 * ((y - top) / deep) ** 0.6, x, y);
        still.dot(x, y, ink);
        this.wet[y * still.width + x] = ink + 1;
      }
    }
  }

  private pier(still: Field, x: number, y: number, phone: boolean) {
    const from = x - (phone ? 6 : 20);
    still.rect(from, y + 1, x - from + 8, 1, 7);
    still.rect(from, y + 2, x - from + 8, 2, 1);
    for (let k = from + 1; k < x + 4; k += 6) {
      still.rect(k, y + 2, 2, 9, 0);
      still.rect(k, y - 2, 1, 3, 2);
    }
    // Barrels wait there.
    for (const [bx, by] of [[x - 3, y - 4], [x + 2, y - 4], [x, y - 8]] as const) {
      still.rect(bx, by, 4, 5, 2);
      still.rect(bx, by, 1, 5, 6);
      still.rect(bx, by + 2, 4, 1, 5);
    }
  }

  private castle(still: Field, x: number, foot: number) {
    this.panes = [];
    const tower = (left: number, wide: number, high: number, roof: number, panes: Spot[] = []) => {
      const top = foot - high;
      still.rect(x + left, top, wide, high + 3, 1);
      still.rect(x + left, top, 1, high, 6);
      still.rect(x + left + 1, top, 1, high, 3);
      if (roof) {
        still.rect(x + left - 1, top, wide + 2, 1, 5);
        for (let j = 0; j < roof; j++) {
          const half = ((wide + 1) / 2) * (1 - j / roof);
          const middle = left + (wide - 1) / 2;
          const [from, to] = [Math.round(middle - half), Math.round(middle + half)];
          still.rect(x + from, top - 1 - j, to - from + 1, 1, 0);
          still.dot(x + from, top - 1 - j, 7);
        }
        still.rect(x + left + Math.floor((wide - 1) / 2), top - roof - 3, 1, 3, 1);
      } else for (let k = left - 1; k < left + wide + 1; k += 3) still.rect(x + k, top - 2, 2, 3, k < left ? 5 : 1);
      for (const [px, py] of panes) this.panes.push([x + left + px, top + py, 2]);
    };
    tower(40, 11, 27, 13, [[5, 6], [5, 14]]);
    tower(15, 7, 29, 11, [[3, 6], [3, 13]]);
    tower(10, 46, 16, 0, [[4, 4], [38, 4], [43, 4]]);
    tower(25, 14, 36, 17, [[4, 6], [9, 6], [4, 14], [9, 14]]);
    tower(56, 9, 19, 10, [[4, 5]]);
    tower(1, 9, 21, 10, [[4, 6], [4, 13]]);
    tower(0, 68, 8, 0);
    // The gate.
    still.rect(x + 30, foot - 8, 6, 9, 9);
    still.rect(x + 31, foot - 9, 4, 1, 9);
    for (const k of [31, 34]) still.rect(x + k, foot - 9, 1, 10, 6);
    still.rect(x + 30, foot - 5, 6, 1, 6);
  }

  private lamps(still: Field, way: Way, to: (spot: Spot) => Spot) {
    const { width, height } = still;
    const before = still.at.slice();
    const bodies = new Field(width, height);
    this.posts = way.lanterns.map((lantern) => {
      const [x, y] = to([lantern.x, lantern.y]).map(Math.round);
      const art = LAMPS[lantern.size];
      const [left, top] = [x - (art[0].length >> 1), y - art.length + 1];
      const panes: Spot[] = [];
      art.forEach((row, dy) =>
        [...row].forEach((ink, dx) => {
          if (ink === ".") return;
          if (ink === "g") panes.push([left + dx, top + dy]);
          bodies.dot(left + dx, top + dy, ink === "g" ? 3 : parseInt(ink, 16));
        }),
      );
      const along = this.road.reduce((best, [rx, ry], i) => (Math.hypot(rx - x, ry - y) < Math.hypot(this.road[best][0] - x, this.road[best][1] - y) ? i : best), 0);
      return { ...lantern, left, top, panes, along, light: { at: new Uint32Array(0), full: new Uint8Array(0), low: new Uint8Array(0) } };
    });
    still.lay(bodies, 0, 0);
    for (const post of this.posts) {
      const reach = REACH[post.size];
      const [cx, cy] = post.panes[4];
      const [at, full, low]: [number[], number[], number[]] = [[], [], []];
      for (let y = Math.max(cy - reach, 0); y <= Math.min(cy + reach * 1.9, height - 1); y++) {
        for (let x = Math.max(cx - Math.round(reach * 1.6), 0); x <= Math.min(cx + reach * 1.6, width - 1); x++) {
          const i = Math.floor(y) * width + x;
          const under = before[i];
          if (bodies.at[i] !== CLEAR || under === 0) continue;
          const far = Math.hypot(x - cx, y - cy);
          // Air glows around the flame, and the stones of the road under it more.
          const stone = under >= 4 && under <= 7 && y > cy + reach * 0.5;
          const light = stone ? 4.2 * Math.exp(-(((x - cx) / (reach * 0.8)) ** 2)) : 5.4 * Math.exp(-((far / (reach * 0.42)) ** 1.15));
          const [bright, dim] = [Math.min(mix(under + light, x, y), 11), Math.min(mix(under + light * 0.72, x, y), 11)];
          if (bright === under) continue;
          at.push(i);
          full.push(bright);
          low.push(dim);
        }
      }
      post.light = { at: Uint32Array.from(at), full: Uint8Array.from(full), low: Uint8Array.from(low) };
    }
    // The coach waits a few steps before the lantern that is being built.
    const here = this.posts.find(({ step }) => step === HERE);
    this.stand = here ? here.along - 27 : this.road.length - 1;
  }

  paint(field: Field, seconds: number) {
    if (this.began < 0) this.began = seconds + 0.6;
    const t = this.calm ? 1 : Math.min(Math.max((seconds - this.began) / 5, 0), 1);
    const at = this.stand * (t < 0.5 ? 2 * t * t : 1 - 2 * (1 - t) ** 2);

    this.panes.forEach(([x, y, high], i) => {
      const dim = noise(i * 57 + Math.floor(seconds * 1.7 + i * 0.37) * 131) > 0.86;
      field.rect(x, y, 1, high, dim ? 8 : 11);
      field.dot(x, y + high, dim ? 7 : 9);
    });
    this.glints(field, seconds);
    field.lay(this.flags[Math.floor(seconds * 3) % 2], this.ship.x, this.ship.y - 37 + Math.round(Math.sin(seconds * 1.1)));
    this.bats(field, seconds);

    for (const post of this.posts) {
      const beat = noise(Math.floor(seconds * 9) * 13 + post.step * 7);
      if (post.step < HERE ? at >= post.along - 6 : post.step === HERE && t === 1 && beat > 0.35) this.burn(field, post, post.step < HERE ? beat > 0.16 || post.step === this.touched : beat > 0.7, beat);
      else if (post.step === this.touched) for (const [x, y] of post.panes) field.dot(x, y, 7);
    }
    this.drive(field, at, t, seconds);
  }

  private burn(field: Field, { light, panes }: Post, bright: boolean, beat: number) {
    const inks = bright ? light.full : light.low;
    for (let i = 0; i < inks.length; i++) field.at[light.at[i]] = inks[i];
    panes.forEach(([x, y], i) => field.dot(x, y, i % 3 === 1 ? 13 : i < 3 && beat < 0.4 ? 10 : 12));
  }

  private drive(field: Field, at: number, t: number, seconds: number) {
    const i = Math.min(Math.round(at), this.road.length - 2);
    const [x, y] = this.road[i];
    const back = this.road[Math.min(i + 4, this.road.length - 1)][0] < this.road[Math.max(i - 4, 0)][0];
    const looks = back ? this.coach.back : this.coach.on;
    const drives = t > 0 && t < 1;
    const picture = drives ? looks.rides[Math.floor(at / 7) % 2] : looks.stands[seconds % 3.4 < 0.5 ? 1 : 0];
    field.lay(picture, Math.round(x) - (picture.width >> 1), Math.round(y) - picture.height + 4 + (drives && Math.floor(at / 7) % 2 ? -1 : 0));
  }

  private glints(field: Field, seconds: number) {
    const { top, right } = this.sea;
    for (let i = 0; i < 22; i++) {
      const y = top + 2 + Math.floor(noise(i * 5 + 900) ** 1.3 * (field.height - top - 3));
      const long = 3 + Math.floor(noise(i * 5 + 901) * 9);
      const x = Math.round((noise(i * 5 + 902) * right + seconds * (0.6 + noise(i * 5 + 903) * 1.6)) % Math.max(right - long, 1));
      if (Math.sin(seconds * 0.8 + noise(i * 5 + 904) * 6.3) < -0.2) continue;
      for (let k = x; k < x + long; k++) if (this.wet[y * field.width + k]) field.dot(k, y, noise(i * 5 + 905) > 0.75 ? 10 : 8);
    }
  }

  private bats(field: Field, seconds: number) {
    const gate = this.road[this.road.length - 1];
    const along = ((seconds + 12) % 26) / 12;
    if (along > 1) return;
    for (let i = 0; i < 6; i++) {
      const x = Math.round(gate[0] + 44 - 120 * along + (i % 3) * 9 + i * 3);
      const y = Math.round(gate[1] - 40 + 14 * Math.sin(along * 3 + i) + (i % 2) * 6 - i);
      for (const [dx, dy] of BAT[Math.floor(seconds * 7 + i * 0.6) % 2]) field.dot(x + dx, y + dy, 0);
    }
  }
}

const BAT: Spot[][] = [[[-2, -1], [-1, 0], [0, 0], [1, 0], [2, -1], [0, 1]], [[-2, 1], [-1, 0], [0, 0], [1, 0], [2, 1], [0, 1]]];

const HORSE = {
  stands: `
...........c....
..........dcc...
.........dccc7..
........ddcccccc
.......ddcc..ccb
8..cccccdcc.....
8ccccccccc......
8ccccccccb......
.ccccccccb......
.cb..bb.cb......
.c...b..c.......
.c...b..c.......
.b...b..b.......`,
  nods: `
................
...........c....
..........dcc...
.........dccc7..
........ddcccccc
8..cccccdcc..ccb
8ccccccccc......
8ccccccccb......
.ccccccccb......
.cb..bb.cb......
.c...b..c.......
.c...b..c.......
.b...b..b.......`,
  runs: `
...........c....
..........dcc...
.........dccc7..
88......ddcccccc
..8....ddcc..ccb
..8ccccccccc....
..ccccccccc.....
..cccccccccc....
.ccb.....bccc...
.cb.......b.cc..
cb.........b..c.
c...........b...
................`,
  gathers: `
................
...........c....
..........dcc...
88.......dccc7..
..8.....ddcccccc
..8cccccdcc..ccb
..ccccccccc.....
..ccccccccb.....
...cccccccb.....
...bcc.bccc.....
....cc.bc.......
...cc...cc......
................`,
};
const BOX = `
.................55
...............555.
.......1111....4c4.
...22222222222..44.
..211111111111244..
.777777777777744...
..8111181111814444.
..81bb18bb118.44...
..81bb18bb118......
..81111811118......
..88888888888......
...877777778.......`;

/** The coach on its way to the right: two pale horses before a red box. `beat` is one of two pictures. */
function coach(beat: number, stands: boolean): Field {
  const field = new Field(48, 19);
  field.lay(drawn(BOX), 0, 1);
  for (const [x, y, r] of [[5, 14, 4], [13, 15, 3]] as const) {
    for (let k = 0; k < 24; k++) field.dot(Math.round(x + r * Math.cos((k * Math.PI) / 12)), Math.round(y + r * Math.sin((k * Math.PI) / 12)), 10);
    for (let k = 0; k < 2; k++) {
      const turn = (k * Math.PI) / 2 + (beat && !stands ? Math.PI / 4 : 0);
      field.line(Math.round(x - (r - 1) * Math.cos(turn)), Math.round(y - (r - 1) * Math.sin(turn)), Math.round(x + (r - 1) * Math.cos(turn)), Math.round(y + (r - 1) * Math.sin(turn)), 6);
    }
    field.dot(x, y, 12);
  }
  field.line(15, 12, 26, 10, 5);
  field.line(18, 6, 34, 8, 6);
  const [first, second] = stands ? [HORSE.stands, beat ? HORSE.nods : HORSE.stands] : beat ? [HORSE.runs, HORSE.gathers] : [HORSE.gathers, HORSE.runs];
  // The far one a shade darker, and a thin shadow of the near one on it.
  const [away, near] = [drawn(first), drawn(second)];
  for (let i = 0; i < away.at.length; i++) if (away.at[i] !== CLEAR) away.at[i] = Math.max(away.at[i] - 2, 6);
  field.lay(away, 32, 4);
  for (let y = 0; y < near.height; y++) for (let x = 0; x < near.width; x++) if (near.at[y * near.width + x] !== CLEAR) for (const [dx, dy] of [[1, 0], [-1, 0], [0, -1]]) if (field.at[(y + 6 + dy) * field.width + x + 24 + dx] < CLEAR) field.dot(x + 24 + dx, y + 6 + dy, 2);
  field.lay(near, 24, 6);
  return field;
}

/** The same picture to the other side. */
function turned(field: Field): Field {
  const other = new Field(field.width, field.height);
  for (let y = 0; y < field.height; y++) for (let x = 0; x < field.width; x++) other.at[y * field.width + field.width - 1 - x] = field.at[y * field.width + x];
  return other;
}

/** The ship at the pier, its sails rolled up. `flag` is one of the two pictures of its pennant. */
function moored(flag: number): Field {
  const ship = new Field(52, 46);
  for (const [x0, y0, x1, y1] of [[17, 3, 2, 29], [17, 3, 32, 6], [32, 5, 50, 25], [17, 5, 9, 31], [17, 5, 25, 31], [32, 7, 26, 31], [32, 7, 39, 31]]) ship.line(x0, y0, x1, y1, 2);
  ship.rect(17, 1, 2, 32, 0);
  ship.rect(32, 4, 2, 29, 0);
  ship.line(40, 32, 51, 25, 0);
  for (const [mast, y, half] of [[17, 9, 7], [17, 18, 10], [32, 11, 6], [32, 19, 9]] as const) {
    ship.rect(mast - half, y, half * 2 + 2, 1, 0);
    // A sail rolled up under its yard.
    for (let k = -half + 1; k <= half; k++) {
      ship.dot(mast + k, y + 1, noise(k + mast * y) > 0.3 ? 12 : 11);
      if (noise(k * 3 + mast * y) > 0.25) ship.dot(mast + k, y + 2, (k + half) % 5 === 0 ? 8 : 10);
    }
  }
  for (let k = 0; k < 8; k++) ship.rect(19 + k, 1 + ((k + flag * 2) % 4 > 1 ? 1 : 0), 1, 3 - Math.floor(k / 4), 8);
  ship.poly([[1, 28], [9, 28], [10, 32], [32, 33], [44, 29], [42, 35], [37, 43], [6, 43], [2, 37]], 1);
  ship.line(1, 28, 9, 28, 8);
  ship.line(10, 32, 32, 33, 8);
  ship.line(32, 33, 43, 29, 8);
  ship.line(4, 37, 40, 37, 3);
  for (const x of [11, 17, 23, 29, 35]) {
    ship.rect(x, 35, 2, 2, 11);
    ship.dot(x + 1, 36, 9);
  }
  ship.rect(4, 31, 2, 2, 12);
  return ship;
}
