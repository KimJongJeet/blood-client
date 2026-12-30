// The picture behind a page's title: a night with blood along its upper edge, a dark moon, and before the moon what the page
// is about.

import { bank } from "./clouds";
import { Drips, fringe } from "./drips";
import { drawn, Field, mix, noise } from "./pixels";

export type Subject = { art: string };
/** Where the page leaves room for the subject, its middle and half its width, and the box its words stand in. */
export type Place = { x: number; y: number; r: number; words: { top: number; right: number } };

/** Seconds between two drops. */
const REST = 1.7;

const CRATERS: [x: number, y: number, r: number][] = [[-0.5, 0.42, 0.17], [0.42, -0.5, 0.2], [-0.62, -0.3, 0.12], [0.62, 0.36, 0.15], [0.02, 0.76, 0.1]];

export class Night {
  private still = new Field(0, 0);
  private drips!: Drips;
  private stars: { x: number; y: number; ink: number; phase: number }[] = [];
  private painted = 0;
  private next = 0;

  /** Whether the picture was set up for a panel of this size. */
  fits(field: Field): boolean {
    return field.width === this.still.width && field.height === this.still.height;
  }

  build({ width, height }: Field, { art }: Subject, place: Place) {
    this.still = new Field(width, height, 0);
    const { words } = place;
    const drips = fringe(width, 15);
    for (const drip of drips) {
      drip.holds = drip.x < words.right;
      if (drip.holds) drip.long = Math.min(drip.long, (drip.most = Math.min(drip.most, words.top - 3)));
    }
    this.drips = new Drips(drips, () => height + 3);
    const { still } = this;
    const { x: x0, y: y0, r } = place;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const far = Math.max(Math.hypot(x - x0, y - y0) - r, 0);
        still.dot(x, y, mix(0.1 + 2.3 * (y / height) ** 2.6 + 2.6 * Math.exp(-far / 11) + 1.6 * Math.exp(-far / 42), x, y));
      }
    }
    this.stars = Array.from({ length: Math.round(width / 5) }, (_, i) => ({ x: Math.floor(noise(i * 3 + 40) * width), y: 3 + Math.floor(noise(i * 3 + 41) ** 1.2 * height * 0.8), ink: noise(i * 3 + 42) > 0.75 ? 8 : 5, phase: noise(i * 3 + 43) * 9 }))
      .filter(({ x, y }) => Math.hypot(x - x0, y - y0) > r + 4 && (x > words.right || y < words.top));
    this.moon(place);
    bank(still, Math.round(x0 - r * 3.4), width + 8, height + 2, Math.round(r * 0.62), 23, [6, 5, 4, 3]);
    const subject = drawn(art);
    still.lay(subject, Math.round(x0 - subject.width / 2), Math.round(y0 - subject.height / 2));
  }

  paint(field: Field, seconds: number) {
    const step = Math.min(Math.max(seconds - this.painted, 0), 0.1);
    this.painted = seconds;
    field.at.set(this.still.at);
    for (const { x, y, ink, phase } of this.stars) if (Math.sin(seconds * 0.9 + phase * 7) > -0.7) field.dot(x, y, ink);
    if (seconds > this.next) {
      this.next = seconds + REST * (0.6 + noise(Math.floor(seconds * 7)));
      this.drips.bleed(1);
    }
    this.drips.paint(field, step);
  }

  private moon({ x: x0, y: y0, r }: Place) {
    for (let y = -r; y <= r; y++) {
      for (let x = -r; x <= r; x++) {
        const far = Math.hypot(x, y);
        if (far > r + 0.3) continue;
        const side = (x * 0.62 + y * 0.78) / r;
        let shade = far > r - 1 && side < 0.1 ? 7 : 5.3 - 1.1 * side;
        for (const [cx, cy, cr] of CRATERS) {
          const [dx, dy] = [x - cx * r, y - cy * r];
          const deep = Math.hypot(dx, dy) - cr * r;
          if (deep < 0) shade = 4;
          else if (deep < 1 && dx + dy > 0) shade = 6;
        }
        this.still.dot(x0 + x, y0 + y, mix(shade, x0 + x, y0 + y, 0.6));
      }
    }
  }
}
