import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { gunzip } from "node:zlib";
import type { Sign } from "./letters.ts";

// What our pixel font does not have, as dots: Chinese, Japanese, Korean, Cyrillic, Greek, and the little pictures that people
// put into the name of a coin. They come from GNU Unifont, under the SIL Open Font License 1.1 (`src/assets/OFL.txt`), and
// `scripts/signs.mjs` packed them into one file. Arabic, Hebrew, Thai and the like are not among them: their letters have to be
// joined or run the other way, and one by one they would be wrong.

/** The first and the last code of every block in the file, in its order. */
export const BLOCKS: readonly (readonly [from: number, to: number])[] = [
  [0x250, 0x2af], [0x370, 0x3ff], [0x400, 0x52f], [0x530, 0x58f], [0x10a0, 0x10ff], [0x2030, 0x205e], [0x2070, 0x209f], [0x20a0, 0x20cf],
  [0x2100, 0x23ff], [0x2460, 0x27bf], [0x2900, 0x297f], [0x2b00, 0x2bff], [0x3000, 0x303f], [0x3040, 0x30ff], [0x3105, 0x312f], [0x3130, 0x318f],
  [0x3200, 0x33ff], [0x3400, 0x4dbf], [0x4e00, 0x9fff], [0xac00, 0xd7a3], [0xf900, 0xfaff], [0xff00, 0xffef],
  [0x1f300, 0x1f64f], [0x1f680, 0x1f6ff], [0x1f900, 0x1f9ff], [0x1fa70, 0x1faff],
];
/** A sign is this many dots wide and high, and two bytes hold a row of it. */
export const SIDE = 16;
export const BYTES = SIDE * 2;
/** Chinese and what is written like it stands in a square, however much of that it fills. */
const SQUARES = [0x2e80, 0xffff];
/** The row that lies under the line. */
const LINE = 14;

function signIn(file: Uint8Array, char: string): Sign | undefined {
  const code = char.codePointAt(0)!;
  let at = 0;
  for (const [from, to] of BLOCKS) {
    if (code >= from && code <= to) {
      at += (code - from) * BYTES;
      const dots: [number, number][] = [];
      for (let i = 0; i < SIDE * SIDE; i++) if ((file[at + (i >> 3)] >> (7 - (i & 7))) & 1) dots.push([i % SIDE, Math.floor(i / SIDE) - LINE]);
      if (!dots.length) return undefined;
      if (code >= SQUARES[0] && code <= SQUARES[1]) return { wide: SIDE + 1, dots, fine: true };
      const [left, right] = [Math.min(...dots.map(([x]) => x)), Math.max(...dots.map(([x]) => x))];
      return { wide: right - left + 3, dots: dots.map(([x, y]) => [x - left, y]), fine: true };
    }
    at += (to - from + 1) * BYTES;
  }
  return undefined;
}

let file: Promise<Uint8Array | null> | undefined;

/** Looks signs up in the file. Without it there are none. */
export async function moreSigns(): Promise<(char: string) => Sign | undefined> {
  file ??= readFile(join(process.cwd(), "src/assets/signs.gz")).then(promisify(gunzip)).catch(() => null);
  const all = await file;
  return (char) => (all ? signIn(all, char) : undefined);
}
