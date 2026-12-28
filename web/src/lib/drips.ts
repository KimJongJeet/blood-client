// Blood that hangs from an edge, in large pixels. It creeps down, and now and then it lets a drop go.

import { type Field, noise, wavy } from "./pixels";

/** `holds` is for one that hangs above words: it swells, but no drop of it may fall through them. */
export type Drip = { x: number; y: number; long: number; most: number; wide: number; pace: number; wait: number; holds?: boolean };
type Drop = { x: number; y: number; fast: number; floor: number };

/** Pixels a second, every second. */
const GRAVITY = 210;

/** Drips side by side along the upper edge of a picture. */
export function fringe(width: number, longest = 15): Drip[] {
  const drips: Drip[] = [];
  for (let x = 5, i = 0; x < width - 4; x += 7 + Math.floor(noise(i * 11 + 300) * 15), i++) {
    const most = 4 + Math.floor(noise(i * 11 + 301) ** 2 * longest);
    drips.push({ x, y: 1, long: most * noise(i * 11 + 302), most, wide: noise(i * 11 + 303) > 0.5 ? 3 : 2, pace: 1.2 + noise(i * 11 + 304) * 2.4, wait: 0 });
  }
  return drips;
}

export class Drips {
  private drops: Drop[] = [];
  /** Drops that are still to fall, how many fell, and seconds until the next. */
  private due = 0;
  private fallen = 0;
  private pause = 0;

  /** `floor` says how deep the nth drop falls at `x`, `land` hears where it ended. */
  constructor(private readonly drips: Drip[], private readonly floor: (x: number, n: number) => number, private readonly land?: (x: number, y: number) => void) {}

  /** So many drops are to fall within the next second. */
  bleed(drops: number) {
    this.due = Math.min(this.due + drops, 12);
  }

  paint(field: Field, step: number) {
    for (let x = 0; x < field.width; x++) {
      const thick = 1 + Math.round(1.3 * wavy(x / 5, 700));
      for (let y = 0; y < thick; y++) field.dot(x, y, y === thick - 1 ? 6 : 7);
    }
    // Every drop comes from one of the drips that are closest to letting go.
    this.pause -= step;
    if (this.due > 0 && this.pause <= 0) {
      this.pause = 1 / Math.max(this.due * 1.2, 4);
      this.due--;
      this.fallen++;
      const ripe = this.drips.filter(({ wait, holds }) => wait <= 0 && !holds).sort((a, b) => b.long / b.most - a.long / a.most)[Math.floor(noise(this.fallen) * 6)];
      if (ripe) this.release(ripe);
    }
    for (const drip of this.drips) {
      drip.wait = Math.max(drip.wait - step, 0);
      drip.long = Math.min(drip.long + drip.pace * step, drip.most);
      const { x, y, wide } = drip;
      const long = Math.round(drip.long);
      field.rect(x, y, wide, long, 7);
      if (wide > 1) field.rect(x, y, 1, Math.max(long - 2, 0), 9);
      if (wide === 3 && long > 5) {
        field.rect(x - 1, y + long - 4, 5, 3, 7);
        field.rect(x, y + long - 1, 3, 1, 6);
        field.dot(x, y + long - 4, 11);
      } else if (long > 1) field.dot(x + wide - 1, y + long - 1, 6);
    }
    this.drops = this.drops.filter((drop) => {
      drop.fast += GRAVITY * step;
      drop.y += drop.fast * step;
      if (drop.y >= drop.floor) {
        this.land?.(drop.x, drop.floor);
        return false;
      }
      const y = Math.round(drop.y);
      field.dot(drop.x, y - 1, 8);
      field.rect(drop.x, y, 2, 2, 8);
      field.dot(drop.x, y, 10);
      return true;
    });
  }

  private release(drip: Drip) {
    const x = drip.x + (drip.wide > 2 ? 1 : 0);
    this.drops.push({ x, y: drip.y + drip.long, fast: 8, floor: this.floor(x, this.fallen) });
    drip.long *= 0.45;
    drip.wait = 0.5;
  }
}
