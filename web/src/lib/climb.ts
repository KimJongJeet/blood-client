// The night of /roadmap: a road climbs from the harbour up to the castle, with a lantern for every step (`lib/road.ts`).
// What is done burns, what is being built has half a flame, the rest is dark, and a coach stands where we are. The front page shows
// the same road as a strip.

import { castle, lights } from "./castle";
import { bank } from "./clouds";
import { coach, moored, turned } from "./coach";
import type { Place, Show } from "./panorama";
import { CLEAR, Field, mix, noise, wavy } from "./pixels";
import { HERE, STEPS } from "./road";
import { moon } from "./scenery";
import { type Lantern, type Spot, STRIPS, trace, type Way, WAYS } from "./way";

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

type Post = Lantern & { left: number; top: number; panes: Spot[]; along: number; light: { at: Uint32Array; full: Uint8Array; low: Uint8Array; half: Uint8Array } };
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
  private panes: ReturnType<typeof castle> = [];
  private stand = 0;
  private began = -1;
  private painted = 0;
  private arrived = false;
  private sea = { top: 0, right: 0 };
  /** Where the water can be seen, with its ink plus one. */
  private wet = new Uint8Array(0);
  private ship = { x: 0, y: 0 };
  private flags: Field[] = [];
  private coach!: { on: Looks; back: Looks };

  /** `strip` is for the front page: one row, and the castle small in the distance. */
  constructor(private readonly strip = false) {}

  build(still: Field, { room, phone }: Place) {
    const way = (this.strip ? STRIPS : WAYS)[phone ? "tall" : "wide"];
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
    const on = { rides: [0, 1].map((beat) => coach(beat, false)), stands: [0, 1].map((beat) => coach(beat, true)) };
    this.coach = { on, back: { rides: on.rides.map(turned), stands: on.stands.map(turned) } };
    if (this.strip) {
      this.distance(still, phone ? [still.width * 0.79, Math.max(still.height * 0.42, 40)] : gate);
      this.hillsides(still, false);
      return this.lamps(still, way, to);
    }

    // Behind everything: the sky over the sea, the moon behind the castle, clouds.
    const horizon = Math.round(phone ? gate[1] + 16 : pier[1] - 30);
    for (let y = 0; y < horizon + (phone ? 60 : 0); y++) for (let x = 0; x < still.width; x++) still.dot(x, y, mix(0.15 + 5.6 * Math.min(y / horizon, 1) ** 2.7, x, y));
    const r = phone ? 23 : 27;
    moon(still, Math.round(gate[0] + (phone ? 4 : 2)), Math.round(gate[1] - r - 1), r);
    bank(still, gate[0] - 92, gate[0] - 18, Math.round(gate[1]) + 12, 24, 11, [7, 6, 5, 4]);
    bank(still, gate[0] + 14, still.width + 12, Math.round(gate[1]) + 14, 30, 41, [7, 6, 5, 4]);
    if (!phone) this.water(still, horizon, Math.round(pier[0] + 70));

    this.panes = castle(still, Math.round(gate[0]), Math.round(gate[1]) + 1);
    this.hillsides(still, phone);
    if (phone) this.water(still, Math.round(pier[1]) + 4, still.width);

    this.ship = { x: Math.round(phone ? pier[0] + 26 : pier[0] - 41), y: Math.round(pier[1]) + (phone ? 14 : 1) };
    this.pier(still, Math.round(pier[0]), Math.round(pier[1]), phone);
    this.lamps(still, way, to);
    for (let i = 0; i < this.wet.length; i++) if (this.wet[i] && still.at[i] !== this.wet[i] - 1) this.wet[i] = 0;
    this.flags = [0, 1].map(moored);
  }

  /** Behind the strip: a glow, and the castle small on a hill of its own. */
  private distance(still: Field, [x0, y0]: Spot) {
    const [x, foot] = [Math.round(x0), Math.round(y0)];
    for (let y = 0; y < still.height; y++) for (let k = 0; k < still.width; k++) still.dot(k, y, mix(0.15 + 5.2 * Math.min(y / (still.height * 0.72), 1) ** 2.2, k, y));
    moon(still, x + 1, foot - 17, 15);
    bank(still, x - 96, x - 14, foot + 9, 17, 11, [7, 6, 5, 4]);
    bank(still, x + 12, still.width + 40, foot + 9, 19, 41, [7, 6, 5, 4]);
    this.panes = castle(still, x, foot + 1, 0.62);
    for (let k = 0; k < still.width; k++) {
      const top = Math.round(foot + 1 + Math.max(Math.abs(k - x) - 23, 0) ** 1.15 * 0.24 + 2.4 * wavy(k / 7, 61) * Math.min(Math.abs(k - x) / 40, 1));
      for (let y = top; y < still.height; y++) still.dot(k, y, y === top ? 5 : mix(3.4 - Math.min((y - top) / 9, 1.3), k, y));
    }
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
      return { ...lantern, left, top, panes, along, light: { at: new Uint32Array(0), full: new Uint8Array(0), low: new Uint8Array(0), half: new Uint8Array(0) } };
    });
    still.lay(bodies, 0, 0);
    for (const post of this.posts) {
      const reach = REACH[post.size];
      const [cx, cy] = post.panes[4];
      const [at, full, low, half]: number[][] = [[], [], [], []];
      for (let y = Math.max(cy - reach, 0); y <= Math.min(cy + reach * 1.9, height - 1); y++) {
        for (let x = Math.max(cx - Math.round(reach * 1.6), 0); x <= Math.min(cx + reach * 1.6, width - 1); x++) {
          const i = Math.floor(y) * width + x;
          const under = before[i];
          if (bodies.at[i] !== CLEAR || under === 0) continue;
          const far = Math.hypot(x - cx, y - cy);
          // Air glows around the flame, and the stones of the road under it more.
          const stone = under >= 4 && under <= 7 && y > cy + reach * 0.5;
          const light = stone ? 4.2 * Math.exp(-(((x - cx) / (reach * 0.8)) ** 2)) : 5.4 * Math.exp(-((far / (reach * 0.42)) ** 1.15));
          const [bright, dim, faint] = [1, 0.72, 0.4].map((part) => Math.min(mix(under + light * part, x, y), 11));
          if (bright === under) continue;
          at.push(i);
          full.push(bright);
          low.push(dim);
          half.push(faint);
        }
      }
      post.light = { at: Uint32Array.from(at), full: Uint8Array.from(full), low: Uint8Array.from(low), half: Uint8Array.from(half) };
    }
    // The coach waits a few steps before the lantern that is being built.
    const here = this.posts.find(({ step }) => step === HERE);
    this.stand = here ? here.along - 27 : this.road.length - 1;
  }

  paint(field: Field, seconds: number) {
    // The ride begins when somebody looks, not when the page has loaded.
    if (this.began < 0 || (!this.arrived && seconds - this.painted > 1.5)) this.began = seconds + 0.6;
    this.painted = seconds;
    const t = this.calm ? 1 : Math.min(Math.max((seconds - this.began) / 5, 0), 1);
    if (t === 1) this.arrived = true;
    const at = this.stand * (t < 0.5 ? 2 * t * t : 1 - 2 * (1 - t) ** 2);

    lights(field, this.panes, seconds);
    if (!this.strip) {
      this.glints(field, seconds);
      field.lay(this.flags[Math.floor(seconds * 3) % 2], this.ship.x, this.ship.y - 37 + Math.round(Math.sin(seconds * 1.1)));
      this.bats(field, seconds);
    }

    for (const post of this.posts) {
      const beat = noise(Math.floor(seconds * 9) * 13 + post.step * 7);
      const { done, building } = STEPS[post.step];
      if (done ? at >= post.along - 6 : building) this.burn(field, post, beat);
      else if (post.step === this.touched) for (const [x, y] of post.panes) field.dot(x, y, 7);
    }
    this.drive(field, at, t, seconds);
  }

  /** Over half a flame the top of the glass stays dark. */
  private burn(field: Field, { step, light, panes }: Post, beat: number) {
    const { done } = STEPS[step];
    const touched = step === this.touched;
    const inks = light[done ? (touched || beat > 0.16 ? "full" : "low") : touched ? "low" : "half"];
    for (let i = 0; i < inks.length; i++) field.at[light.at[i]] = inks[i];
    panes.forEach(([x, y], i) => {
      if (done || i > 2) field.dot(x, y, i % 3 === 1 ? 13 : beat < 0.4 && (i < 3 || !done) ? 10 : 12);
    });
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
