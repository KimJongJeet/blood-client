import "server-only";
import sharp from "sharp";
import { DOT, HIGH, WIDE } from "./coin-card";
import { letter } from "./letters";
import { type Box, Panorama } from "./panorama";
import { Field, SPILL } from "./pixels";
import { Tally } from "./tally";

// The picture of a shared link to /replay: the page's own first picture with the count of this moment, painted here instead of in a browser.

/** Where the figures and the two lines of words stand, in pixels of the picture. */
const FIGURES: Box = { left: 14, top: 15, right: 226, bottom: 74 };
const WORDS: Box = { left: 15, top: 78, right: 186, bottom: 108 };
const LINES: [words: string, foot: number, ink: number][] = [["blocks in a row", 91, 13], ["Same bank hash as Solana", 106, 11]];

function write(field: Field, words: string, left: number, foot: number, ink: number) {
  let x = left;
  for (const char of words) {
    const sign = letter(char)!;
    for (const [dx, dy] of sign.dots) field.dot(x + dx, foot + dy, ink);
    x += sign.wide;
  }
}

/** The picture as a file. */
export async function replayCard(count: number): Promise<Uint8Array<ArrayBuffer>> {
  const [field, night, tally] = [new Field(WIDE / DOT, HIGH / DOT), new Panorama(), new Tally()];
  tally.calm = true;
  tally.reach(count);
  night.build(field, tally, { words: { ...FIGURES, bottom: WORDS.bottom }, also: WORDS, room: FIGURES, phone: true });
  // Two seconds of it, until the figures are as full as they should be.
  for (let step = 0; step < 40; step++) night.paint(field, 100 + step / 20, tally);
  for (const [words, foot, ink] of LINES) write(field, words, WORDS.left, foot, ink);
  const pixels = Uint32Array.from(field.at, (ink) => SPILL[ink]);
  const raw = { width: field.width, height: field.height, channels: 4 as const };
  return new Uint8Array(await sharp(new Uint8Array(pixels.buffer), { raw }).flatten().resize(WIDE, HIGH, { kernel: "nearest" }).jpeg({ quality: 92, chromaSubsampling: "4:4:4" }).toBuffer());
}
