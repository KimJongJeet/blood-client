// The night that every large picture of an inner page begins with: blood along its upper edge, stars, and a sky that glows
// towards the ground. What stands in it is up to the page.

import { Drips, fringe } from "./drips";
import { Field, mix, noise } from "./pixels";

/** A box of the page in pixels of the picture. */
export type Box = { left: number; top: number; right: number; bottom: number };
/** `words` is where the title stands, so nothing bright may lie behind it, and `also` where others stand. `room` is free for what the picture is about:
 *  beside the words, or on a phone under them. */
export type Place = { words: Box; also?: Box; room: Box; phone: boolean };

/** What a page shows in its night. */
export interface Show {
  /** Paints what never moves, once for every size, and again after `stale` was set. */
  build(still: Field, place: Place): void;
  /** Paints what moves. `step` is the time since the last picture, 0.1 s at most. */
  paint(field: Field, seconds: number, step: number): void;
  /** How bright the sky gets at the ground, 0 to 9. */
  glow?: number;
  stale?: boolean;
  /** Whether the sky is seen there, for a picture that stands indoors: stars shine nowhere else. */
  sky?(x: number, y: number): boolean;
  /** So many drops are to fall from the upper edge, for something that just happened. */
  drops?: number;
}

/** Seconds between two drops that nobody asked for. */
const REST = 2.4;

export class Panorama {
  private still = new Field(0, 0);
  private stars: { x: number; y: number; ink: number; phase: number }[] = [];
  private drips!: Drips;
  private painted = 0;
  private next = 0;

  /** Whether the picture was set up for a panel of this size. */
  fits(field: Field, show: Show): boolean {
    return !show.stale && field.width === this.still.width && field.height === this.still.height;
  }

  build({ width, height }: Field, show: Show, place: Place) {
    const quiet = [place.words, ...(place.also ? [place.also] : [])];
    show.stale = false;
    this.still = new Field(width, height, 0);
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) this.still.dot(x, y, mix(0.15 + (show.glow ?? 4.6) * (y / height) ** 2.3, x, y));
    const behind = (x: number, y: number) => quiet.some(({ left, top, right, bottom }) => x > left - 3 && x < right + 3 && y > top - 3 && y < bottom + 3);
    this.stars = Array.from({ length: Math.round((width * height) / 340) }, (_, i) => ({ x: Math.floor(noise(i * 3 + 40) * width), y: 4 + Math.floor(noise(i * 3 + 41) ** 1.3 * height * 0.72), ink: noise(i * 3 + 42) > 0.78 ? 8 : 5, phase: noise(i * 3 + 43) * 9 })).filter(({ x, y }) => !behind(x, y));
    show.build(this.still, place);
    // A star before a tree or a wall would be a hole in it.
    this.stars = this.stars.filter(({ x, y }) => (show.sky ? show.sky(x, y) : this.still.at[y * width + x] < 4));
    const drips = fringe(width, 16);
    for (const drip of drips) {
      const under = quiet.find(({ left, right }) => drip.x > left - 4 && drip.x < right + 4);
      drip.holds = Boolean(under);
      if (under) drip.long = Math.min(drip.long, (drip.most = Math.max(Math.min(drip.most, under.top - 3), 1)));
    }
    this.drips = new Drips(drips, () => height + 3);
  }

  paint(field: Field, seconds: number, show: Show) {
    const step = Math.min(Math.max(seconds - this.painted, 0), 0.1);
    this.painted = seconds;
    field.at.set(this.still.at);
    for (const { x, y, ink, phase } of this.stars) if (Math.sin(seconds * 0.9 + phase * 7) > -0.7) field.dot(x, y, ink);
    show.paint(field, seconds, step);
    if (show.drops) this.drips.bleed(show.drops);
    else if (seconds > this.next) this.drips.bleed(1);
    if (show.drops || seconds > this.next) this.next = seconds + REST;
    show.drops = 0;
    this.drips.paint(field, step);
  }
}
