// A blood tube for every slot of the chain, side by side, four to a leader, moving as fast as the chain does. A tube fills
// while the shreds of its block come in. Once the last signature in it held, plasma rises to the top, as it does in a tube
// of blood. It is all made of large pixels: a tube is a few rectangles, and its numbers below count such pixels.

import { type Gap, gap, TURN } from "./block";
import { capColour } from "./clients";
import type { Past } from "./feed-types";
import { count, short } from "./format";
import { INK, mix } from "./pixels";

/** Seconds the rack stays behind the slowest of the last blocks, so that it knows what comes next. */
const BEHIND = 2.8;
/** Beyond this it does not wait. */
const PATIENCE = 8;
/** Shreds that fill a tube. */
const FULL = 1100;
/** Milliseconds a slot takes, until the blocks themselves tell. */
const SLOT = 218;
/** CSS pixels to one of the rack's. */
const DOT = 3;
/** Rows of the cap. A tube is eight wide, its glass one of them on either side. */
const CAP = 5;
/** CSS pixels for the two lines under every four tubes. */
const LINES = 54;
/** Glass as long as nothing passed in it, and after that. */
const CLEAR = "rgba(255,218,200,0.26)";
const LIT = "rgba(255,218,200,0.72)";

export type Seen = { slot: number; row?: Past; gap?: Gap };
/** Paints a rectangle of a tube, in the rack's pixels from its upper left corner. */
type Put = (left: number, top: number, wide: number, high: number, ink: number | string) => void;

const clamp = (x: number, least = 0, most = 1) => Math.min(Math.max(x, least), most);

/** Goes on by `move` and makes up for some of what is still missing to `goal`: at least `least` moves, at most `most`. */
const follow = (at: number, goal: number, move: number, pull: number, least: number, most: number) => at + clamp(move + (goal - at - move) * pull, least * move, most * move);

export class Rack {
  /** Where the pointer is. The rack stands still under it. */
  hold: number | null = null;
  private past: Past[] = [];
  private rows = new Map<number, Past>();
  /** The node's clock less the page's, and the time the rack shows, in seconds. */
  private offset = -Infinity;
  private behind = BEHIND;
  private clock = 0;
  private line = { slot: 0, made: 0, rate: 1 / SLOT };
  /** The slot that starts to fill now, with its fraction. */
  private head = 0;
  private painted = 0;
  private seen: number | null = null;
  private family = "";
  private place = { pitch: 1, edge: 0 };
  /** The plasma on top of the blood, by how deep it is. */
  private hot = new Map<number, HTMLCanvasElement>();

  constructor(private readonly tell: (seen: Seen | null) => void) {}

  /** Takes in the blocks that passed. `at` is the node's time in milliseconds, `seconds` the page's own. */
  take(at: number, past: Past[], seconds: number) {
    this.past = past;
    this.rows = new Map(past.map((row) => [row[0], row]));
    this.offset = Math.max(this.offset - 0.02, at / 1000 - seconds);
    const last = past.slice(-32);
    if (last.length < 2) return;
    const [first, newest] = [last[0], last.at(-1)!];
    this.behind = Math.min(Math.max(...last.map((row) => row[7])) / 1000, PATIENCE) + BEHIND;
    const mean = (of: 0 | 6) => first[of] + last.reduce((sum, row) => sum + (row[of] - first[of]), 0) / last.length;
    const rate = (newest[0] - first[0]) / Math.max(newest[6] - first[6], 1);
    this.line = { slot: mean(0), made: mean(6), rate: clamp(rate, 1 / 500, 1 / 100) };
  }

  /** The slot whose tube stands at `x`. */
  private at(x: number): number {
    return Math.floor(this.head + (x - this.place.edge) / this.place.pitch);
  }

  /** The block in it. */
  row(x: number): Past | undefined {
    return this.rows.get(this.at(x));
  }

  paint(context: CanvasRenderingContext2D, width: number, height: number, seconds: number) {
    const step = Math.min(Math.max(seconds - this.painted, 0), 1);
    this.painted = seconds;
    const newest = this.past.at(-1);
    if (!newest) return;
    // Clock and rack run a little faster or slower to where they should be, but never back.
    const time = seconds + this.offset - this.behind;
    this.clock = Math.abs(time - this.clock) > 6 ? time : follow(this.clock, time, step, 1 - Math.exp(-step / 2), 0.6, 2);
    const now = this.clock * 1000;
    const { slot, made, rate } = this.line;
    const goal = Math.min(slot + (now - made) * rate, newest[0] + TURN);
    if (Math.abs(goal - this.head) > 80) this.head = goal;
    else if (this.hold === null) this.head = follow(this.head, goal, step * rate * 1000, 1 - Math.exp(-step * 2.3), 0, 3);

    // Whole pixels of the screen, whatever its scale, or the edges would blur.
    const scale = context.getTransform().a;
    const dot = Math.round(DOT * scale) / scale;
    const pitch = (width < 640 ? 11 : 13) * dot;
    const edge = width - pitch * 1.4;
    this.place = { pitch, edge };
    this.family ||= getComputedStyle(context.canvas).fontFamily;
    const tall = Math.floor((height - LINES) / dot);
    context.imageSmoothingEnabled = false;

    const pointed = this.hold === null ? null : this.at(this.hold);
    const from = Math.floor(this.head - edge / pitch) - TURN;
    for (let at = from; at <= this.head + 2; at++) {
      const x = Math.round((edge - (this.head - at) * pitch + (pitch - 8 * dot) / 2) * scale) / scale;
      const put: Put = (left, top, wide, high, ink) => {
        context.fillStyle = typeof ink === "number" ? INK[ink] : ink;
        context.fillRect(x + left * dot, top * dot, wide * dot, high * dot);
      };
      if (at === pointed) put(-2, 0, 12, tall + 2, "rgba(255,255,255,0.09)");
      const row = this.rows.get(at);
      if (row) this.tube(context, put, x, dot, tall, row, now, seconds);
      else this.bare(put, tall, at > newest[0]);
      if (at % TURN === 0) this.lines(context, x, at, pitch * (TURN - 1) + 8 * dot, height);
    }

    if (pointed !== this.seen) {
      this.seen = pointed;
      this.tell(pointed === null ? null : { slot: pointed, row: this.rows.get(pointed), gap: gap(this.past, pointed) });
    }
  }

  /** Two walls and a round foot. */
  private glass(put: Put, tall: number, ink: string) {
    for (const side of [0, 7]) put(side, CAP, 1, tall - CAP - 2, ink);
    for (const side of [1, 6]) put(side, tall - 2, 1, 1, ink);
    put(2, tall - 1, 4, 1, ink);
  }

  /** A slot without a block, or one that is still to come. */
  private bare(put: Put, tall: number, coming: boolean) {
    if (coming) return this.glass(put, tall, "rgba(255,218,200,0.14)");
    for (let y = CAP; y < tall - 3; y += 4) for (const side of [0, 7]) put(side, y, 1, 2, CLEAR);
    put(2, tall - 1, 4, 1, CLEAR);
  }

  private tube(context: CanvasRenderingContext2D, put: Put, x: number, dot: number, tall: number, row: Past, now: number, seconds: number) {
    const [slot, , [, , client], shreds, , , made, late] = row;
    const came = clamp((now - made) / Math.max(late * 0.86, 1));
    const since = (now - made - late) / 1000;
    const high = Math.round((tall - CAP - 5) * Math.min(shreds / FULL, 1) * came * came * (3 - 2 * came));
    const level = tall - 1 - high;

    put(1, CAP, 6, tall - CAP - 2, "rgba(255,218,200,0.05)");
    if (high > 1) {
      const [body, light, shade] = since > 0 ? [8, 9, 7] : [6, 7, 5];
      put(1, level, 6, high - 1, body);
      put(2, tall - 2, 4, 1, shade);
      put(6, level, 1, high - 1, shade);
      put(2, level + 2, 1, Math.max(high - 7, 0), light);
      put(1, level, 6, 1, since > 0 ? 13 : 9);
      const risen = clamp(since / 0.9);
      const deep = Math.round(high * 0.46 * risen * risen * (3 - 2 * risen));
      if (deep > 0) context.drawImage(this.plasma(deep), x + dot, level * dot, 6 * dot, deep * dot);
    }
    // Shreds on their way down.
    if (came > 0 && came < 1) {
      for (let i = 0; i < 5; i++) {
        const fall = (seconds * 2.6 + i / 5 + slot * 0.37) % 1;
        put(1 + Math.floor(((i * 0.618 + slot * 0.29) % 1) * 6), CAP + Math.floor((level - CAP) * fall * fall), 1, 1, 10);
      }
    }
    put(1, CAP + 2, 1, Math.max(level - CAP - 4, 0), "rgba(255,255,255,0.16)");
    this.glass(put, tall, since > 0 ? LIT : CLEAR);

    put(-1, 0, 10, CAP, came > 0 ? capColour(client) : "rgba(255,255,255,0.18)");
    put(-1, 0, 10, 1, "rgba(255,255,255,0.4)");
    put(-1, CAP - 2, 10, 2, "rgba(0,0,0,0.3)");
  }

  /** White hot at its surface, and pixel by pixel redder down to the blood. */
  private plasma(deep: number): HTMLCanvasElement {
    const known = this.hot.get(deep);
    if (known) return known;
    const strip = document.createElement("canvas");
    [strip.width, strip.height] = [6, deep];
    const context = strip.getContext("2d")!;
    for (let y = 0; y < deep; y++) {
      for (let x = 0; x < 6; x++) {
        context.fillStyle = INK[mix(13.2 - 5 * (y / deep) ** 1.5 - (x === 5 ? 1 : 0), x, y, 0.9)];
        context.fillRect(x, y, 1, 1);
      }
    }
    this.hot.set(deep, strip);
    return strip;
  }

  /** Under the four tubes of a leader: who it is, and the first of its slots. One who made no block at all leaves a gap,
   *  and that has to say so, or it looks as if we had missed them. */
  private lines(context: CanvasRenderingContext2D, x: number, first: number, wide: number, height: number) {
    const leader = [0, 1, 2, 3].map((i) => this.rows.get(first + i)).find((row) => row !== undefined)?.[2];
    if (!leader && [0, TURN - 1].some((i) => gap(this.past, first + i) !== "empty")) return;
    const y = height - LINES + 11;
    context.fillStyle = "rgba(255,255,255,0.16)";
    context.fillRect(x, y, wide, 2);
    context.textBaseline = "alphabetic";
    context.font = `600 15px ${this.family}`;
    context.fillStyle = "rgba(255,255,255,0.86)";
    context.fillText(leader ? short(leader[1], 4) : "No block", x, y + 20);
    context.font = `400 15px ${this.family}`;
    context.fillStyle = "rgba(255,255,255,0.56)";
    context.fillText(count(first), x, y + 40);
  }
}
