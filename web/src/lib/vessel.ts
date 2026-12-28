// The vessel a block collects in: one drop for every shred, thirty-two to a row, because that many share one signature. They
// fall in from the last row up. While the signatures are checked the dark ones turn bright, from the top down.

import { SET } from "./block";
import type { Block } from "./feed-types";
import { INK } from "./pixels";

/** Rows the vessel has room for before its drops have to shrink. */
const ROWS = 23;
/** Room between the outer drops and the glass, in drops. */
const GAP = 1;
/** Width over height of the canvas. */
export const SHAPE = (SET + 2 * GAP + 0.4) / (ROWS + 1);
/** Pixels from one drop to the next. A drop is five of them wide. */
const PITCH = 6;
/** Seconds a drop falls, seconds the drops of one reading are spread over, and by how much they miss that beat. */
const FALL = 0.55;
const SPREAD = 0.8;
const STRAY = 0.3;
/** How much of a block may turn bright in a second. */
const REACTION = 0.65;
/** Drops that turn at the same time. */
const FRONT = 2 * SET;
/** Seconds the last block takes to leave. */
const LEAVE = 0.5;

type Fill = { slot: number; lands: Float64Array; full: number; bright: number };
type Look = "dark" | "bright" | "hot";

/** A drop, by how far each pixel is from its light, and the inks for that. */
const DROP = [".222.", "23122", "21222", "22221", ".111."];
const LOOKS: Record<Look, [shade: number, body: number, light: number]> = { dark: [3, 4, 6], bright: [7, 8, 10], hot: [11, 12, 13] };

function drop(look: Look): HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 5;
  const context = canvas.getContext("2d")!;
  DROP.forEach((row, y) =>
    [...row].forEach((pixel, x) => {
      if (pixel === ".") return;
      context.fillStyle = INK[LOOKS[look][Number(pixel) - 1]];
      context.fillRect(x, y, 1, 1);
    }),
  );
  return canvas;
}

export class Vessel {
  private now: Fill | null = null;
  private before: { fill: Fill; at: number } | null = null;
  private goal = 0;
  private painted = 0;
  private drops: Record<Look, HTMLCanvasElement> | null = null;

  /** Takes in what the feed says about the block. `calm` puts every drop in its place at once. */
  pour(block: Block, seconds: number, calm: boolean) {
    if (this.now?.slot !== block.slot) {
      if (this.now) this.before = { fill: this.now, at: seconds };
      this.now = { slot: block.slot, lands: new Float64Array(block.have.length * SET).fill(Infinity), full: 0, bright: 0 };
    }
    const { lands } = this.now;
    const fresh: number[] = [];
    for (let i = lands.length - 1; i >= 0; i--) {
      if (lands[i] === Infinity && (block.have[Math.floor(i / SET)] >>> i % SET) & 1) fresh.push(i);
    }
    fresh.forEach((i, k) => (lands[i] = calm ? 0 : seconds + FALL + (k / fresh.length) * SPREAD + ((i * 0.618034) % 1) * STRAY));
    if (fresh.length && !calm) this.now.full = seconds + FALL + SPREAD + STRAY;
    this.goal = block.signatures ? block.checked / block.signatures : 0;
    if (calm) this.now.bright = this.goal;
  }

  paint(context: CanvasRenderingContext2D, width: number, height: number, seconds: number) {
    const step = Math.min(seconds - this.painted, 0.1);
    this.painted = seconds;
    context.imageSmoothingEnabled = false;
    // Whole pixels of the screen, or the edges would blur.
    const scale = context.getTransform().a;
    const sharp = (size: number) => Math.max(Math.floor(size * scale), 1) / scale;
    const dot = sharp(width / (SET + 2 * GAP + 0.4) / PITCH);
    const half = dot * PITCH * (SET / 2 + GAP);
    const left = sharp(width / 2 - half);
    const wide = Math.round((2 * half) / dot);
    const tall = Math.floor(height / dot);

    // The glass: two walls and a foot with stepped corners.
    const put = (x: number, y: number, across: number, down: number, ink: string) => {
      context.fillStyle = ink;
      context.fillRect(left + x * dot, y * dot, across * dot, down * dot);
    };
    put(1, 0, wide - 2, tall - 1, "rgba(255,218,200,0.04)");
    const glass = "rgba(255,218,200,0.55)";
    for (const x of [0, wide - 1]) put(x, 0, 1, tall - 6, glass);
    for (const [x, y] of [[1, 6], [2, 4], [3, 3]]) for (const at of [x, wide - 1 - x]) put(at, tall - y, 1, y === 6 ? 2 : 1, glass);
    put(4, tall - 2, wide - 8, 1, glass);

    if (this.before) {
      const gone = (seconds - this.before.at) / LEAVE;
      if (gone < 1) this.lay(context, this.before.fill, dot, width, tall, seconds, 1 - gone, gone * gone * 30);
      else this.before = null;
    }
    if (this.now) {
      if (seconds > this.now.full) this.now.bright = Math.min(this.goal, this.now.bright + step * REACTION);
      this.lay(context, this.now, dot, width, tall, seconds, 1, 0);
    }
    put(2, 2, 1, tall - 14, "rgba(255,255,255,0.2)");
  }

  private lay(context: CanvasRenderingContext2D, fill: Fill, whole: number, width: number, tall: number, seconds: number, alpha: number, sink: number) {
    const scale = context.getTransform().a;
    const rows = fill.lands.length / SET;
    const floor = (tall - 4) * whole;
    const dot = Math.min(whole, Math.max(Math.floor((floor / rows / PITCH) * scale), 1) / scale);
    const pitch = dot * PITCH;
    const [left, top] = [Math.round(((width - pitch * SET + dot) / 2) * scale) / scale, floor - pitch * rows + sink];
    const { dark, bright, hot } = (this.drops ??= { dark: drop("dark"), bright: drop("bright"), hot: drop("hot") });
    const draw = (sprite: HTMLCanvasElement, x: number, y: number) => context.drawImage(sprite, x, Math.round(y / dot) * dot, 5 * dot, 5 * dot);

    context.globalAlpha = alpha;
    const front = fill.bright * (fill.lands.length + FRONT);
    for (let i = 0; i < fill.lands.length; i++) {
      const [x, seat] = [left + (i % SET) * pitch, top + Math.floor(i / SET) * pitch];
      const wait = fill.lands[i] - seconds;
      if (wait > 0) {
        // The seats that are still free, and what falls into them.
        context.fillStyle = "rgba(255,218,200,0.13)";
        context.fillRect(x + 2 * dot, Math.round(seat / dot) * dot + 2 * dot, dot, dot);
        if (wait < FALL) draw(hot, x, seat - (seat + pitch) * (1 - (1 - wait / FALL) ** 2));
        continue;
      }
      // One after the other they light up, and keep some of it.
      const turned = (front - i) / FRONT;
      draw(wait > -0.12 || (turned > 0.25 && turned < 0.75) ? hot : turned >= 0.75 ? bright : dark, x, seat);
    }
    context.globalAlpha = 1;
  }
}
