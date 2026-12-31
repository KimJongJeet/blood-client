import sharp, { type SharpOptions } from "sharp";
import { pictureType } from "./coin-image.ts";

// The picture of a coin as this site hands it out: small, and drawn anew by us, so that nothing of a file that a stranger has
// put somewhere ever reaches a browser.

/** The longest side in pixels. The lists show a picture at 40, a card at about 250. */
const SIDE = 256;
/** One that has more pixels than this, all its frames together, is not meant to be looked at. */
const MOST: SharpOptions = { limitInputPixels: 100_000_000, failOn: "truncated" };
const SECONDS = 8;
/** An SVG is measured in points, and so many of them are an inch. */
const POINTS = 72;
/** What is nowhere brighter than this, of 255, cannot be told from black. */
const UNSEEN = 48;

// Nothing else that the library could read is ever handed to it.
sharp.block({ operation: ["VipsForeignLoad"] });
sharp.unblock({ operation: ["Heif", "Jpeg", "Nsgif", "Png", "Svg", "Webp"].map((kind) => `VipsForeignLoad${kind}`) });
// Each of them is drawn once, and then it is in the cache of the route.
sharp.cache(false);

const draw = (bytes: Uint8Array, side: number, options: SharpOptions) =>
  sharp(bytes, { ...MOST, autoOrient: true, ...options }).timeout({ seconds: SECONDS }).resize(side, side, { fit: "inside", withoutEnlargement: true });

/** An SVG has lines and no pixels, so it is drawn as large as we want it. What it names outside of itself is not looked for. */
async function drawLines(bytes: Uint8Array, side: number) {
  const { width, height } = await sharp(bytes, MOST).metadata();
  const drawn = await draw(bytes, side, { density: Math.min(Math.max((POINTS * side) / Math.max(width, height), 1), 100_000) }).png().toBuffer();
  // Our pages are black. A black logo on nothing would not be seen on them.
  const { channels } = await sharp(await sharp(drawn).flatten({ background: "#000" }).toBuffer()).stats();
  return channels.every(({ max }) => max < UNSEEN) ? sharp(drawn).flatten({ background: "#fff" }).png().toBuffer() : drawn;
}

/** The picture that these bytes are, or null if they are none. One that moves goes on moving. */
export async function small(bytes: Uint8Array, side = SIDE): Promise<{ bytes: Uint8Array; contentType: string } | null> {
  const type = pictureType(bytes);
  if (!type) return null;
  // The smaller a picture is, the less anybody sees of what was left out.
  const still = side < SIDE ? { quality: 60 } : { smartSubsample: true };
  const paint = (animated: boolean) => draw(bytes, side, { animated }).webp(animated ? { quality: 60, effort: 2 } : still).toBuffer();
  try {
    if (type === "image/svg+xml") return { bytes: await drawLines(bytes, side), contentType: "image/png" };
    const moves = type === "image/gif" || type === "image/webp";
    // Of one that is too long to be drawn as a whole there is still the first frame.
    return { bytes: await (moves ? paint(true).catch(() => paint(false)) : paint(false)), contentType: "image/webp" };
  } catch {
    return null;
  }
}
