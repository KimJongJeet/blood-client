// The night of /physics: the round window of a cathedral has a pane for every set of shreds of a real block. A pane fills with
// light as its shreds came in, from the middle of the window outwards, and as soon as the block is whole and checked, its
// light falls into the nave. The time in it goes slower than it did, and can be held and pulled back by hand.

import type { Arrival } from "./arrivals";
import { type Nave, nave, shadow } from "./nave";
import type { Place, Show } from "./panorama";
import { Field } from "./pixels";

/** So many times slower than it was. */
export const SLOWER = 24;
/** Seconds that the whole window shines before the next block, and that the time waits after somebody pulled it. */
const SHINES = 3.4;
const WAITS = 1.5;
/** Where the rings of panes begin and end, in parts of the window. */
const RINGS = [0, 0.2, 0.45, 0.72, 1];

/** A pixel of glass: where it is, of which pane, how far from the inner end of it, and its ink in the dark and in the light. */
type Glass = { at: number; pane: number; along: number; dark: number; ink: number };
/** A pixel of the nave that looks different in the light, and how much light it takes. */
type Turn = { at: number; night: number; day: number; turn: number };
type Pane = { from: number; to: number; lit: number };

export class Rose implements Show {
  glow = 1;
  stale = false;
  drops = 0;
  block: Arrival | null = null;
  /** Seconds since the first shred of the block, on its own clock. */
  time = 0;
  /** Whether a hand holds the time right now. */
  held = false;
  /** The block has had its time, and another one may come. */
  onEnd?: () => void;

  private still!: Field;
  private here: Nave = { x: 0, y: 0, r: 0, floor: 0, foot: 0, flames: [] };
  private turns: Turn[] = [];
  private glass: Glass[] = [];
  private carpet: { at: number; glass: Glass; thin: boolean }[] = [];
  /** Without a block the window is dark. */
  private panes: Pane[] = Array.from({ length: 32 }, () => ({ from: 1e9, to: 2e9, lit: 0 }));
  private light = 0;
  private shone = -1;
  private rests = 0;
  private waits = 0;
  private now = 0;
  private painted = 0;

  /** Another block, with a window of its own. */
  show(block: Arrival) {
    this.block = block;
    [this.time, this.rests, this.waits] = [0, 0, 0];
    // The sets by their place in the block, and that is from the middle outwards.
    this.panes = [...block.sets].sort((a, b) => a.index - b.index).map(({ from, to }) => ({ from: from - block.first!, to: to - block.first!, lit: 0 }));
    if (this.still) this.cut();
  }

  /** Seconds until the block was whole and checked. */
  get long(): number {
    const { block } = this;
    return block ? Math.max(block.whole!, block.checked ?? 0) - block.first! : 0;
  }

  pull(time: number) {
    this.time = Math.min(Math.max(time, 0), this.long);
    [this.rests, this.waits] = [0, WAITS];
  }

  /** The time goes on. The picture calls it as long as somebody sees it, and the numbers under it on their own. */
  go(now: number) {
    const step = Math.min(Math.max(now - this.now, 0), 0.3);
    this.now = now;
    if (!this.block || this.held) return;
    if ((this.waits -= step) > 0) return;
    if (this.time < this.long) this.time = Math.min(this.time + step / SLOWER, this.long);
    else if ((this.rests += step) > SHINES) {
      this.rests = 0;
      this.onEnd?.();
    }
  }

  build(still: Field, place: Place) {
    const day = new Field(still.width, still.height, 0);
    day.at.set(still.at);
    this.here = nave(still, place, 0);
    nave(day, place, 1);
    this.still = still;
    this.turns = [];
    for (let at = 0; at < still.at.length; at++) {
      if (still.at[at] === day.at[at]) continue;
      const [x, y] = [at % still.width, Math.floor(at / still.width)];
      const far = Math.min(Math.hypot(x - this.here.x, y - this.here.y) / 190, 1);
      this.turns.push({ at, night: still.at[at], day: day.at[at], turn: 0.05 + 0.85 * far + ((x + y) % 2) * 0.05 });
    }
    this.shone = -1;
    this.cut();
  }

  /** Cuts the window into as many panes as the block has sets: one in the middle, and three rings around it. */
  private cut() {
    const { x: cx, y: cy, r, floor } = this.here;
    const { width, height } = this.still;
    // A small block has fewer sets than a window needs panes, and some of them get two.
    const rest = this.panes.length - 1;
    const inner = Math.max(Math.round(rest * 0.19), 4);
    const middle = Math.max(Math.round(rest * 0.33), 6);
    const many = [1, inner, middle, Math.max(rest - inner - middle, 8)];
    const first = [0, 1, 1 + inner, 1 + inner + middle];
    const found = new Map<number, Glass>();
    this.glass = [];
    for (let j = -r; j <= r; j++) {
      for (let i = -r; i <= r; i++) {
        const far = Math.hypot(i, j);
        if (far > r - 0.2) continue;
        const ring = RINGS.findIndex((_, k) => far < RINGS[k + 1] * r);
        const [from, to] = [RINGS[ring] * r, RINGS[ring + 1] * r + (ring === 3 ? 0.6 : 0)];
        let [pane, edge, corner] = [0, to - far, false];
        if (ring) {
          const turn = ((Math.atan2(i, -j) / (Math.PI * 2) + 1 + (ring % 2 ? 0 : 0.5 / many[ring])) % 1) * many[ring];
          const part = turn - Math.floor(turn);
          pane = (first[ring] + Math.floor(turn)) % this.panes.length;
          // Petals: straight at the inner end, and round at the outer one.
          const arc = (Math.PI * 2 * far) / many[ring];
          const round = Math.min((Math.PI * to) / many[ring], (to - from) * 0.55);
          const aside = Math.max(Math.abs(part - 0.5) * arc - Math.max(arc / 2 - round, 0), 0);
          const up = round - (to - far);
          const straight = Math.min(Math.min(part, 1 - part) * arc, far - from, to - far);
          edge = Math.min(straight, up > 0 ? round - Math.hypot(aside, up) : Infinity);
          // Between the tips of two petals there is a corner of deep red glass.
          corner = edge < -0.75;
          if (corner) edge = to - far;
        }
        if (edge < 0.7) continue;
        const tone = corner ? 6 : [13, pane % 2 ? 12 : 10, pane % 2 ? 9 : 8, pane % 2 ? 11 : 8][ring];
        const ink = corner ? tone : Math.min(edge < 1.5 ? tone - 2 : edge > 3.4 ? tone + 1 : tone, 13);
        const one = { at: (cy + j) * width + cx + i, pane, along: ring ? (far - from) / (to - from) : far / to, dark: corner || edge < 1.5 ? 1 : edge > 3.4 ? 3 : 2, ink };
        this.glass.push(one);
        found.set((j + r) * 1000 + i + r, one);
      }
    }
    // The same window once more, as its light lies on the floor.
    this.carpet = [];
    const [near, end] = [floor + 2, Math.min(height - 2, floor + 44)];
    for (let y = near; y <= end; y++) {
      const t = (y - near) / (end - near);
      const wide = (38 + 26 * t) * Math.sqrt(Math.max(1 - (2 * t - 1) ** 2, 0));
      for (let x = Math.ceil(cx - wide); x <= cx + wide; x++) {
        if ((x + y) % 2 || Math.abs(x - cx) <= shadow(this.here, y) || x < 0 || x >= width) continue;
        const glass = found.get(Math.round(r - (2 * t - 1) * r) * 1000 + Math.round(((x - cx) / (38 + 26 * t)) * r) + r);
        if (glass) this.carpet.push({ at: y * width + x, glass, thin: (x + y * 2) % 4 === 0 });
      }
    }
  }

  paint(field: Field, seconds: number) {
    this.go(seconds);
    // A slow machine paints less often, and there the light must not be slower.
    const step = Math.min(seconds - this.painted, 1);
    this.painted = seconds;
    const { panes, long, still } = this;
    let full = 0;
    for (const pane of panes) {
      pane.lit = Math.min(Math.max((this.time - pane.from) / Math.max(pane.to - pane.from, 0.0005), 0), 1);
      if (pane.lit === 1) full++;
    }
    const whole = long > 0 && this.time >= long;
    this.light += ((whole ? 1 : (full / panes.length) * 0.62) - this.light) * (1 - Math.exp(-6 * step));
    this.shine();

    const { at } = field;
    for (const { at: where, pane, along, dark, ink } of this.glass) {
      const lit = panes[pane]?.lit ?? 0;
      at[where] = lit === 1 ? (whole ? Math.min(ink + 1, 13) : ink) : lit > along ? Math.max(ink - 3, 4) : dark;
    }
    const strong = this.light > 0.7;
    for (const { at: where, glass, thin } of this.carpet) {
      // It does not climb the benches.
      if (still.at[where] > 5 || (!strong && !thin) || panes[glass.pane]?.lit !== 1) continue;
      at[where] = Math.max(glass.ink - (strong ? 3 : 5), 3);
    }
    for (let i = 0; i < this.here.flames.length; i++) {
      const [x, y] = this.here.flames[i];
      const high = Math.sin(seconds * 7 + i * 2.3) + Math.sin(seconds * 11.7 + i) > 0.4 ? 3 : 2;
      for (let k = 0; k < high; k++) field.dot(x, y - k, k === high - 1 ? 9 : 13);
    }
  }

  /** The light in the nave costs nothing as long as it stays the same. */
  private shine() {
    const level = Math.round(this.light * 40) / 40;
    if (level === this.shone) return;
    this.shone = level;
    for (const { at, night, day, turn } of this.turns) this.still.at[at] = turn < level ? day : night;
  }
}
