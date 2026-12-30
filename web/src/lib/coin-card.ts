// The picture that stands for a coin wherever its link is shared. The night, the lake and the frame are those of our pages, and
// the skyline on the shore is the life of the coin, candle by candle. What nobody knows about a coin is not there, and the
// moon takes its place.

import { frame } from "./cabinet";
import { bounds, type Candle } from "./candles";
import { CAPITAL, letter, type Sign } from "./letters";
import { percent } from "./money";
import { Panorama, type Show } from "./panorama";
import { CLEAR, Field, mix, noise, SPILL } from "./pixels";
import { castle, glints, hills, lake, moon } from "./scenery";

/** Pixels, and how many of them a dot of the scene is wide and high. */
export const [WIDE, HIGH, DOT] = [1200, 630, 5];
/** Dots: the frame around the coin's own picture, the room of the skyline, and where the water begins. */
const FRAME = { x: 10, y: 8, side: 64, rim: 4 };
const SKYLINE = { left: 9, right: 230, top: 78, bottom: 110 };
const SHORE = 114;
/** So many candles are the least that make a skyline. */
const FEWEST = 6;
/** A candle is between so many dots wide, with the gap behind it. */
const [NARROW, BROAD] = [4, 17];
/** Where the words stand, in pixels. */
const WORDS = { top: FRAME.y * DOT, foot: (FRAME.y + FRAME.side) * DOT, right: WIDE - FRAME.x * DOT };
/** The moon stands in the sky for a picture that is not there, or rises over the lake for candles that are not. */
const MOON = { sky: { x: 189, y: 46, r: 25 }, lake: { x: 187, y: 101, r: 18 } };

/** What is written is ready to be read. What is not known is null, and no candles are an empty list. */
export type Card = { ticker: string | null; name: string | null; cap: string | null; change: number | null; candles: Candle[] };
/** A picture in full colour, a number to a pixel, as `SPILL` has the inks. */
export type Image = { width: number; height: number; pixels: Uint32Array };
/** How large the coin's own picture is wanted, in pixels, wide and high. */
export const FACE = (FRAME.side - FRAME.rim * 2) * DOT;

/** No more candles than there is room for: where there are too many, neighbours become one. */
export function columns(candles: Candle[], most: number): Candle[] {
  const each = Math.ceil(candles.length / most);
  if (each < 2) return candles;
  const all: Candle[] = [];
  for (let end = candles.length; end > 0; end -= each) {
    const some = candles.slice(Math.max(end - each, 0), end);
    all.unshift({
      time: some[0].time,
      open: some[0].open,
      high: Math.max(...some.map(({ high }) => high)),
      low: Math.min(...some.map(({ low }) => low)),
      close: some[some.length - 1].close,
      volume: some.reduce((sum, { volume }) => sum + volume, 0),
    });
  }
  return all;
}

class Skyline implements Show {
  glow = 5;
  private readonly candles: Candle[];
  private readonly face: boolean;

  constructor(candles: Candle[], face: boolean) {
    [this.candles, this.face] = [candles, face];
  }

  build(still: Field) {
    const towers = columns(this.candles, Math.floor((SKYLINE.right - SKYLINE.left) / NARROW));
    const range = towers.length < FEWEST ? null : bounds(towers, 0, towers.length - 1, 5);
    if (!this.face) moon(still, MOON.sky.x, MOON.sky.y, MOON.sky.r);
    else if (!range) moon(still, MOON.lake.x, MOON.lake.y, MOON.lake.r);
    if (!range) {
      castle(still, 134, SHORE - 8, 0.6);
      hills(still, SHORE - 5, 12, 5);
    }
    lake(still, SHORE);
    if (range) this.towers(still, towers, range);
  }

  private towers(still: Field, towers: Candle[], { low, high }: { low: number; high: number }) {
    const { left, right, top, bottom } = SKYLINE;
    const step = Math.min(Math.floor((right - left) / towers.length), BROAD);
    // The wick is in the middle, so a body is an odd number of dots wide.
    const body = (step - 2) | 1;
    const start = Math.round((left + right - towers.length * step + step - body) / 2);
    const at = (value: number) => Math.round(bottom - ((Math.min(Math.max(value, low), high) - low) / (high - low)) * (bottom - top));
    towers.forEach((candle, i) => {
      const x = start + i * step;
      const [peak, head, foot, deep] = [candle.high, Math.max(candle.open, candle.close), Math.min(candle.open, candle.close), candle.low].map(at);
      const [light, plain, dark] = candle.close >= candle.open ? [13, 12, 11] : [9, 8, 7];
      // Its light falls down to the water, and what is brighter there stays.
      for (let y = foot + 1; y < SHORE; y++) {
        for (let k = 0; k < step; k++) still.dot(x + k, y, Math.max(still.at[y * still.width + x + k], mix(5.4 - (5.4 * (y - foot)) / (SHORE - top), x + k, y)));
      }
      still.rect(x + (body >> 1), peak, 1, deep - peak + 1, dark);
      still.rect(x, head, body, foot - head + 1, plain);
      still.rect(x, head, 1, foot - head + 1, light);
      still.rect(x + body - 1, head, 1, foot - head + 1, dark);
      // And the water shows it once more, broken by the waves.
      const flat = (SHORE - top) / (still.height - SHORE);
      for (let y = SHORE + 1; y < still.height; y++) {
        const up = Math.round(SHORE - (y - SHORE) * flat);
        const near = noise(i * 31 + y);
        if (up <= foot + 1 && up >= head - 1 && near > 0.25) still.rect(x + (near > 0.6 ? 1 : 0), y, Math.max(Math.round(body * near), 2), 1, plain === 12 ? 10 : 8);
      }
    });
  }

  paint(field: Field, seconds: number) {
    glints(field, SHORE, seconds, 0, field.width, 18);
  }
}

/** All pixels of a card. */
class Sheet {
  readonly pixels = new Uint32Array(WIDE * HIGH);

  rect(x: number, y: number, wide: number, high: number, colour: number) {
    const [from, to] = [Math.max(x, 0), Math.min(x + wide, WIDE)];
    for (let j = Math.max(y, 0); from < to && j < Math.min(y + high, HIGH); j++) this.pixels.fill(colour, j * WIDE + from, j * WIDE + to);
  }

  /** A field in large dots. `through` is the ink that is left out. */
  lay(field: Field, x: number, y: number, through?: number) {
    field.at.forEach((ink, i) => {
      if (ink !== through && ink !== CLEAR) this.rect((x + (i % field.width)) * DOT, (y + Math.floor(i / field.width)) * DOT, DOT, DOT, SPILL[ink]);
    });
  }

  show({ width, height, pixels }: Image, x: number, y: number) {
    for (let j = 0; j < height; j++) this.pixels.set(pixels.subarray(j * width, (j + 1) * width), (y + j) * WIDE + x);
  }

  /** A picture on black: only its light is seen. */
  shine({ width, height, pixels }: Image, x: number, y: number) {
    for (let i = 0; i < width * height; i++) {
      const at = (y + Math.floor(i / width)) * WIDE + x + (i % width);
      const [was, light] = [this.pixels[at], pixels[i]];
      this.pixels[at] = (0xff000000 | [0xff, 0xff00, 0xff0000].reduce((all, part) => all | Math.max(was & part, light & part), 0)) >>> 0;
    }
  }

  /** Letters whose dots are `unit` pixels wide and high. They stand on `line` and throw a short shadow. */
  write(words: Sign[], x: number, line: number, unit: number, ink: number) {
    for (const [colour, down] of [[SPILL[1], Math.round(unit * 0.9)], [SPILL[ink], 0]]) {
      let left = x;
      for (const { wide, dots, fine } of words) {
        const size = dotOf(unit, fine);
        for (const [i, j] of dots) this.rect(Math.round(left + i * size), line + j * size + down, fine ? Math.round(size * 1.5) : size, size, colour);
        left += wide * size;
      }
    }
  }
}

/** The dots of a fine sign are smaller, so that it gets a little higher than a capital. */
const dotOf = (unit: number, fine?: boolean) => (fine ? Math.max(Math.round(unit * 0.7), 1) : unit);
const wideOf = (words: Sign[], unit: number) => words.reduce((sum, { wide, fine }) => sum + wide * dotOf(unit, fine), 0) - unit;

/** These words as signs, or null if they would say something else without what we have no signs for. */
export function spelled(words: string, more: (char: string) => Sign | undefined): Sign[] | null {
  const signs: Sign[] = [];
  // What only changes the sign before it, such as the colour of a little picture, is no sign itself.
  for (const char of words.normalize("NFC").replace(/[\p{M}\p{Cf}\u{1f3fb}-\u{1f3ff}]/gu, "").replace(/\s+/g, " ").trim()) {
    const sign = letter(char) ?? more(char);
    if (sign) signs.push(sign);
    else if (/[\p{L}\p{N}]/u.test(char)) return null;
  }
  return signs.some(({ dots }) => dots.length) ? signs : null;
}

/** As many of them as fit, and three dots for the rest. */
function cut(words: Sign[], unit: number, room: number): Sign[] {
  if (wideOf(words, unit) <= room) return words;
  const rest = letter("…")!;
  let many = words.length;
  while (many > 1 && (wideOf([...words.slice(0, many), rest], unit) > room || !words[many - 1].dots.length)) many--;
  return [...words.slice(0, many), rest];
}

/** The largest of these units in which the words have room. */
const fitting = (words: Sign[], units: number[], room: number) => units.find((unit) => wideOf(words, unit) <= room) ?? units[units.length - 1];

/** The card as pixels. `face` is the coin's own picture, `mark` ours, and `more` has the signs that our letters lack. */
export function paintCard(card: Card, face: Image | null, mark: Image | null, more: (char: string) => Sign | undefined): Uint32Array {
  const [sheet, field, night] = [new Sheet(), new Field(WIDE / DOT, HIGH / DOT), new Panorama()];
  const scene = new Skyline(card.candles, Boolean(face));
  const left = face ? (FRAME.x + FRAME.side + 8) * DOT : FRAME.x * DOT;
  const right = face ? WORDS.right : (MOON.sky.x - MOON.sky.r - 5) * DOT;
  const words = { left: left / DOT, top: FRAME.y, right: right / DOT, bottom: FRAME.y + FRAME.side };
  night.build(field, scene, { words, room: SKYLINE, phone: false });
  for (let seconds = 0; seconds < 3; seconds += 0.1) night.paint(field, seconds, scene);
  sheet.lay(field, 0, 0);
  if (face) {
    const edge = new Field(FRAME.side, FRAME.side, 1);
    frame(edge);
    sheet.show(face, (FRAME.x + FRAME.rim) * DOT, (FRAME.y + FRAME.rim) * DOT);
    sheet.lay(edge, FRAME.x, FRAME.y, 1);
  }
  if (mark) sheet.shine(mark, WORDS.right - mark.width, WORDS.top);

  const [ticker, name, cap] = [card.ticker, card.name, card.cap].map((said) => (said ? spelled(said, more) : null));
  // A change that rounds to nothing is none.
  const moved = card.change === null || Math.abs(card.change) < 0.005 ? null : spelled(percent(card.change), more);
  const room = right - left;
  const beside = room - (mark && face ? mark.width + 30 : 0);
  let line = WORDS.top;
  if (ticker) {
    const unit = fitting(ticker, [11, 10, 9, 8, 7, 6, 5, 4].slice(!cap ? 0 : name ? 3 : 1), beside);
    line += unit * CAPITAL;
    sheet.write(cut(ticker, unit, beside), left, line, unit, 13);
    line += 22;
  }
  if (name) sheet.write(cut(name, 4, room), left, line + 4 * CAPITAL, 4, 11);
  // The change stands behind the market cap, and both are as large as they can be together.
  const least = (unit: number) => (cap ? Math.max(Math.round(unit * 0.42), 4) : 7);
  const start = (unit: number) => (cap ? wideOf(cap, unit) + 32 : 0);
  const unit = [13, 12, 11, 10, 9, 8].find((size) => start(size) + (moved ? wideOf(moved, least(size)) : -32) <= room) ?? 7;
  if (cap) sheet.write(cap, left, WORDS.foot, unit, 13);
  if (moved) sheet.write(moved, left + start(unit), WORDS.foot, least(unit), card.change! < 0 ? 9 : 12);
  return sheet.pixels;
}
