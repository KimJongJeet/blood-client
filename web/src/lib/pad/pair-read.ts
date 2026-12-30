import type { PublicKey } from "@solana/web3.js";
import { WSOL } from "../amm.ts";
import { book, type Get, type Raw, unread } from "../book.ts";
import type { PumpCoin } from "../pump.ts";
import { newCoin, readLadder } from "../pump-read.ts";
import { curveOf, SETTINGS } from "../pump-trade.ts";
import { rungsOf } from "../pump-way.ts";
import { QUOTES } from "./pump.ts";
import { CURVE, FEE, startOf } from "./terms.ts";

// What pump.fun lets a new coin be paired with, and what the coin is like then: SOL and USDC, the tokens on its list, and any
// other coin of its own that does not stand on too many others already.

/** Where the settings of the curves say what a pair is good for. */
const AT = { sol: 81, dollars: 1005, dollarMints: 1013, rated: 1045, mostRate: 1046, deepest: 1087 };
/** Behind some keys the list says how many tokens it holds, and then each of them with what a curve starts with. */
const LIST = { count: 104, first: 108, each: 40 };
/** The program goes no deeper than this, whatever its settings say. */
const DEEPEST = 5;

/** The pairs that every curve can start with, and what it counts as paid already in them: SOL, USDC, and then pump.fun's list. */
export function pairsIn(settings: Raw, quotes: Raw | null): Map<string, { start: bigint; listed: boolean }> {
  const global = book(settings);
  const pairs = new Map([[WSOL.toBase58(), { start: global.u64(AT.sol), listed: false }]]);
  for (const mint of global.keys(AT.dollarMints, 1)) pairs.set(mint.toBase58(), { start: global.u64(AT.dollars), listed: false });
  if (!quotes) return pairs;
  const list = book(quotes);
  for (let i = 0; i < list.u32(LIST.count); i++) {
    const mint = list.key(LIST.first + i * LIST.each).toBase58();
    // What stands in the settings goes before the list.
    if (!pairs.has(mint)) pairs.set(mint, { start: list.u64(LIST.first + i * LIST.each + 32), listed: true });
  }
  return pairs;
}

/** What a coin's creator can ask for of every trade, in hundredths of a percent, wherever pump.fun lets one choose. */
export function rateOf(settings: Raw): number {
  const global = book(settings);
  return global.flag(AT.rated) ? Math.min(FEE, Number(global.u64(AT.mostRate))) : 0;
}

/** A coin that is not there yet, as pump.fun would make it right now. */
export interface Born {
  /** Its address is empty. Below it stand the pair, if that is a coin of pump.fun too, and all that one stands on. */
  coin: PumpCoin;
  /** The creator's part that pump.fun is asked for, in hundredths of a percent. For SOL and USDC it has rates of its own. */
  fee: number;
  /** So many of the coins below have to be named, because their prices decide what the curve starts with. */
  named: number;
}

/** Pump.fun refuses the pair. The message says why, in a sentence. */
export class Unfit extends Error {}

/** What a new coin with this pair is like. Throws `Unfit` if pump.fun does not take the pair. */
export async function bornWith(pair: PublicKey, get: Get): Promise<Born> {
  const [settings, quotes, curve] = await get([SETTINGS.curve, QUOTES, curveOf(pair)], [SETTINGS.curve, QUOTES]);
  if (!settings || quotes === undefined || curve === undefined) throw unread();
  const [global, pairs] = [book(settings), pairsIn(settings, quotes)];
  const own = pairs.get(pair.toBase58());
  const money = own && !own.listed;
  const below = money || !curve ? null : await readLadder(pair, get);
  const rungs = below ? rungsOf(below) : [];
  const fee = money ? 0 : rateOf(settings);

  let [start, named] = [own?.start ?? 0n, 0];
  if (!own) {
    if (!below || !curve) throw new Unfit("pump.fun does not take this token as a pair.");
    named = book(curve).u8(141) + 1;
    if (named > Math.min(global.u8(AT.deepest), DEEPEST)) throw new Unfit("This coin stands on too many others already.");
    if (below.mayhem) throw new Unfit("pump.fun does not take a coin in Mayhem Mode as a pair.");
    const read = rungs.slice(0, named);
    const root = pairs.get(read[read.length - 1].quote.mint);
    if (read.some(({ at }) => at === "moving")) throw new Unfit("The curve of this coin is sold out, and its pool opens in a moment.");
    if (!root || read.length < named || read.some(({ at }) => at === "away")) throw new Unfit("pump.fun does not take this coin as a pair.");
    start = startOf(root.start, read);
  }
  const coin = start > 0n ? await newCoin(pair, { ...CURVE, start, fee }, get) : null;
  if (!coin) throw new Unfit("pump.fun does not take this token as a pair.");
  return { coin: rungs.length ? { ...coin, under: rungs } : coin, fee, named };
}
