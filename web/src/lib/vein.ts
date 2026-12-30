// The blood along the lower edge of the menu bar. It rises behind the page one is on and behind what the pointer is over.

import { Field, mix, noise } from "./pixels.ts";

/** An entry of the menu: from where to where it stands, how high the blood is to be there and how high it is. */
export type Tab = { from: number; to: number; want: number; level: number };

/** Pixels that stay free above a full tab. */
const ROOM = 3;

/** The bar without blood: black above, a little red below. */
export function ground(width: number, height: number): Field {
  const field = new Field(width, height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) field.dot(x, y, mix(2.3 * (y / height) ** 2.4, x, y));
  return field;
}

export function paint(field: Field, now: number, step: number, tabs: Tab[], still: Field) {
  const { width, height } = field;
  field.at.set(still.at);

  // How high it stands at every x: small waves everywhere, and every two seconds a beat that runs through.
  const beat = ((now * 0.5) % 1) * (width + 240) - 40;
  const top = new Float32Array(width);
  for (let x = 0; x < width; x++) {
    const swell = 2.2 + 0.7 * Math.sin(x / 9 + now * 1.7) + 0.5 * Math.sin(x / 4.1 - now * 2.6);
    top[x] = swell + 3 * Math.exp(-(((x - beat) / 6) ** 2));
  }
  const deep = new Float32Array(width);
  for (const tab of tabs) {
    const unrest = Math.min(Math.abs(tab.want - tab.level) * 4, 1);
    tab.level += (tab.want - tab.level) * (1 - Math.exp(-11 * step));
    if (Math.abs(tab.want - tab.level) < 0.004) tab.level = tab.want;
    if (tab.level <= 0.01) continue;
    const high = tab.level * (height - ROOM);
    for (let x = Math.max(tab.from - 4, 0); x < Math.min(tab.to + 4, width); x++) {
      const inside = Math.min(x - tab.from, tab.to - 1 - x);
      if (inside < 0) {
        // It climbs up the foot of the tab.
        const foot = [5, 3, 2, 1][-inside - 1] * Math.min(high / 8, 1);
        top[x] = Math.max(top[x], 1.5 + foot);
        continue;
      }
      const wave = (0.5 + 1.4 * unrest) * Math.sin(x / 4.6 + now * 2.1) + 0.35 * Math.sin(x / 2.6 - now * 1.3);
      const corner = inside === 0 ? 3 : inside === 1 ? 1 : 0;
      top[x] = Math.max(top[x], Math.min(high + (tab.level === 1 ? 0.6 : 1) * wave, height - ROOM + 1) - corner);
      deep[x] = Math.max(deep[x], high);
    }
  }

  for (let x = 0; x < width; x++) {
    const high = Math.round(top[x]);
    const y0 = height - high;
    const glint = noise(Math.floor(x / 3) + Math.floor(now * 1.5) * 131) > 0.8;
    for (let y = Math.max(y0, 0); y < height; y++) {
      const down = y - y0;
      field.dot(x, y, down === 0 ? (glint ? 11 : 9) : down === 1 ? 8 : mix(7.7 - 1.7 * Math.min((down - 2) / Math.max(deep[x] || 6, 6), 1), x, y));
    }
  }
}
