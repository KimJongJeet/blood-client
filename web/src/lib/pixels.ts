// What every picture in large pixels on this site is painted with: one row of inks, from black over blood to bone, and a
// field of numbers that point into it.

export const INK = ["#060304", "#12050a", "#20070d", "#340a14", "#4d0d1a", "#6e1021", "#951627", "#bf1c2b", "#df2f34", "#f5534a", "#ff8470", "#ffb49d", "#ffdac8", "#fff4ec"];
/** A pixel that lets through what lies behind it. */
export const CLEAR = 255;
/** The inks as a canvas wants them. The places behind ours are free, for a small picture that keeps colours of its own. */
export const SPILL = new Uint32Array(CLEAR);
SPILL.set(INK.map((ink) => 0xff000000 | (parseInt(ink.slice(5, 7), 16) << 16) | (parseInt(ink.slice(3, 5), 16) << 8) | parseInt(ink.slice(1, 3), 16)));

/** Always the same number between 0 and 1 for the same `n`. */
export function noise(n: number): number {
  let x = Math.imul((Math.floor(n) + 0x9e3779b9) | 0, 0x85ebca6b);
  x ^= x >>> 13;
  x = Math.imul(x, 0xc2b2ae35);
  x ^= x >>> 16;
  return (x >>> 0) / 2 ** 32;
}

/** A smooth line through such numbers. */
export function wavy(x: number, seed: number): number {
  const at = Math.floor(x);
  const t = (x - at) ** 2 * (3 - 2 * (x - at));
  return noise(at * 7919 + seed) * (1 - t) + noise((at + 1) * 7919 + seed) * t;
}

const GRID = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5].map((n) => (n + 0.5) / 16 - 0.5);

/** The ink for a shade between two inks: near the middle pixels of both stand side by side, as on old machines. */
export function mix(shade: number, x: number, y: number, spread = 0.75): number {
  return Math.min(Math.max(Math.floor(shade + 0.5 + GRID[(y & 3) * 4 + (x & 3)] * spread), 0), INK.length - 1);
}

/** A picture written down with a character for every pixel (`lib/art.ts`), as a field. */
export function drawn(art: string): Field {
  const rows = art.trim().split("\n");
  const field = new Field(rows[0].length, rows.length);
  rows.forEach((row, y) => [...row].forEach((ink, x) => ink !== "." && field.dot(x, y, parseInt(ink, 16))));
  return field;
}

export class Field {
  readonly width: number;
  readonly height: number;
  readonly at: Uint8Array;

  constructor(width: number, height: number, ink = CLEAR) {
    this.width = width;
    this.height = height;
    this.at = new Uint8Array(width * height).fill(ink);
  }

  dot(x: number, y: number, ink: number) {
    if (x >= 0 && x < this.width && y >= 0 && y < this.height) this.at[y * this.width + x] = ink;
  }

  rect(x: number, y: number, wide: number, high: number, ink: number) {
    for (let j = y; j < y + high; j++) for (let i = x; i < x + wide; i++) this.dot(i, j, ink);
  }

  line(x0: number, y0: number, x1: number, y1: number, ink: number) {
    const steps = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0));
    for (let k = 0; k <= steps; k++) this.dot(Math.round(x0 + ((x1 - x0) * k) / steps), Math.round(y0 + ((y1 - y0) * k) / steps), ink);
  }

  poly(corners: [x: number, y: number][], ink: number) {
    const [top, foot] = [Math.min(...corners.map(([, y]) => y)), Math.max(...corners.map(([, y]) => y))];
    for (let y = Math.floor(top); y <= foot; y++) {
      const cuts: number[] = [];
      corners.forEach(([x0, y0], i) => {
        const [x1, y1] = corners[(i + 1) % corners.length];
        if (y0 <= y + 0.5 !== y1 <= y + 0.5) cuts.push(x0 + ((y + 0.5 - y0) / (y1 - y0)) * (x1 - x0));
      });
      cuts.sort((a, b) => a - b);
      for (let k = 0; k + 1 < cuts.length; k += 2) for (let x = Math.round(cuts[k]); x < Math.round(cuts[k + 1]); x++) this.dot(x, y, ink);
    }
  }

  /** Lays another field over this one. */
  lay(over: Field, dx: number, dy: number) {
    for (let y = Math.max(-dy, 0); y < Math.min(over.height, this.height - dy); y++) {
      for (let x = Math.max(-dx, 0); x < Math.min(over.width, this.width - dx); x++) {
        const ink = over.at[y * over.width + x];
        if (ink !== CLEAR) this.at[(y + dy) * this.width + x + dx] = ink;
      }
    }
  }

  /** Puts it on a canvas as many pixels wide and high as the field. */
  show(context: CanvasRenderingContext2D, image: ImageData) {
    const out = new Uint32Array(image.data.buffer);
    for (let i = 0; i < this.at.length; i++) out[i] = this.at[i] === CLEAR ? 0 : SPILL[this.at[i]];
    context.putImageData(image, 0, 0);
  }
}
