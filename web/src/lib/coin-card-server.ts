import "server-only";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import sharp, { type Sharp } from "sharp";
import { type Candle, clean } from "./candles";
import { type Card, FACE, HIGH, type Image, paintCard, WIDE } from "./coin-card";
import { short } from "./format";
import { letter } from "./letters";
import type { Market } from "./market";
import { dollars } from "./money";
import { readMarket } from "./node";
import { OURS, readRows } from "./now-price";
import { readCoins, readOurCandles } from "./ours-read";
import { inTime } from "./patience";
import { pictureOf } from "./picture";
import { INK } from "./pixels";
import { moreSigns } from "./signs";
import { hasChart, mayHave, withUnread } from "./unread/merge";
import { readUnread } from "./unread/server";

// The card of a coin as a file, drawn from what our own engine says at this moment.

/** A card, or null if there is none, and for how many seconds that is true. */
export type Drawn = { bytes: Uint8Array<ArrayBuffer> | null; seconds: number };

/** Most stand for a minute. One that lacks a part is only for those who ask at the same moment, and the next is drawn anew. */
const [STANDS, POOR] = [60, 2];
/** So long our engine may think whether there is such a coin, and so long after the question all parts of its card have to be here.
 *  That is time enough to ask twice, and for a new picture to come from wherever its maker has put it. */
const [SAYS_MS, READY_MS] = [1_500, 2_500];
/** The lengths of our engine's candles in seconds, and how many of them are enough for a whole life. */
const LENGTHS = [1, 15, 60, 300, 900, 3_600, 14_400, 86_400];
const ENOUGH = 300;
/** Our logo in the corner is so many pixels high. */
const MARK = 76;
/** So many cards are remembered, and so many drawn in a minute, whoever asks: the rest of the server belongs to the pages. */
const [KEPT, A_MINUTE] = [200, 120];

async function pixelsOf(file: Sharp): Promise<Image> {
  const { data, info } = await file.flatten({ background: INK[0] }).toColourspace("srgb").ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  return { width: info.width, height: info.height, pixels: new Uint32Array(new Uint8Array(data).buffer) };
}

/** The coin's own picture, or null if it has none. Our own address has most of them at hand. */
async function faceOf(mint: string, home: string): Promise<Image | null> {
  const answer = await fetch(new URL(pictureOf(mint), home));
  const file = await answer.arrayBuffer();
  return answer.ok ? pixelsOf(sharp(file).resize(FACE, FACE)) : null;
}

/** All of its life that our engine has seen, or undefined if it does not say. */
async function lifeOf(mint: string, ageMs: number): Promise<Candle[] | undefined> {
  const length = LENGTHS.find((seconds) => ageMs <= seconds * 1000 * ENOUGH) ?? LENGTHS[LENGTHS.length - 1];
  const page = await readMarket(`/market/candles/${mint}/${length}/${ENOUGH + 1}`, 3);
  return page === undefined ? undefined : clean(page && readOurCandles(JSON.parse(page), { what: "cap", unit: "usd" })?.candles);
}

let logo: Promise<Image | null> | undefined;
const mark = () =>
  (logo ??= readFile(join(process.cwd(), "src/assets/logobloodclient.png"))
    .then((file) => pixelsOf(sharp(file).resize({ height: MARK })))
    .catch(() => null));

/** Whether next to nothing lies behind its price, so that our engine does not say what all of it is worth. Then the way that the
 *  price has gone there says nothing either. */
const isHollow = ({ price, supply, cap }: Market) => price === null || (supply !== null && cap === null);

/** A coin that nobody has named goes by its address on our pages, and here by nothing. */
function namesOf({ mint, symbol, name }: Market): Pick<Card, "ticker" | "name"> {
  const nameless = short(mint, 4);
  return { ticker: symbol === nameless ? null : `$${symbol.replace(/^\$+/, "")}`, name: name === nameless || name === symbol ? null : name };
}

let [drawn, since] = [0, 0];
/** Whether so many were drawn within this minute that one more is too much. */
function isEnough(): boolean {
  if (Date.now() - since > 60_000) [drawn, since] = [0, Date.now()];
  return ++drawn > A_MINUTE;
}

async function draw(mint: string, home: string): Promise<Drawn> {
  const ready = Date.now() + READY_MS;
  const page = await inTime(readRows(`/market/of/${mint}`, 3, true), SAYS_MS, undefined);
  const seen = page ? readCoins(JSON.parse(page)) : null;
  if (!seen) return { bytes: null, seconds: POOR };
  const coin = seen.coins.find(({ market }) => market.mint === mint);
  if (!coin) return { bytes: null, seconds: STANDS };
  if (isEnough()) return { bytes: null, seconds: POOR };

  const names = namesOf(coin.market);
  const isPlain = [...`${names.ticker ?? ""}${names.name ?? ""}`].every(letter);
  // Most of an old coin can lie in pools that the engine does not read. Then they say what it is worth, as on its page.
  const isElsewhere = coin.market.cap === null && mayHave(coin.market, null);
  const left = Math.max(ready - Date.now(), 100);
  const [face, unread, life, corner, more] = await Promise.all([
    inTime(faceOf(mint, home), left, undefined),
    isElsewhere ? inTime(readUnread(mint).catch(() => undefined), left, undefined) : null,
    isHollow(coin.market) && !isElsewhere ? [] : inTime(lifeOf(mint, seen.at - (coin.market.made ?? seen.since)), left, undefined),
    mark(),
    isPlain ? () => undefined : moreSigns(),
  ]);
  const market = withUnread(coin.market, null, null, unread).market ?? coin.market;
  const card: Card = {
    ...names,
    cap: market.cap ? dollars(market.cap) : null,
    change: coin.full.includes("24h") && !isHollow(market) ? market.stats["24h"].change : null,
    candles: (!isHollow(market) && hasChart(market) && life) || [],
  };
  // The picture of $BLOOD is the logo already.
  const pixels = paintCard(card, face ?? null, face && mint === OURS ? null : corner, more);
  const file = await sharp(new Uint8Array(pixels.buffer), { raw: { width: WIDE, height: HIGH, channels: 4 } })
    .removeAlpha()
    .jpeg({ quality: 90, chromaSubsampling: "4:4:4" })
    .toBuffer();
  // Without a single candle although somebody has traded it, our engine has not found them yet.
  const { buys, sells } = coin.market.stats["24h"];
  const isWhole = face && unread !== undefined && life && (life.length || isHollow(coin.market) || !(buys + sells));
  return { bytes: new Uint8Array(file), seconds: isWhole ? STANDS : POOR };
}

const kept = new Map<string, { until: number; card: Promise<Drawn> }>();

/** The card of a coin, drawn once for all who ask for it at the same time or soon after. `home` is where this site answers. */
export function cardOf(mint: string, home: string): Promise<Drawn> {
  const before = kept.get(mint);
  if (before && before.until > Date.now()) return before.card;
  kept.delete(mint);
  if (kept.size >= KEPT) kept.delete(kept.keys().next().value!);
  const card = draw(mint, home).catch((): Drawn => ({ bytes: null, seconds: POOR }));
  const one = { until: Infinity, card };
  kept.set(mint, one);
  void card.then(({ seconds }) => (one.until = Date.now() + seconds * 1000));
  return card;
}
