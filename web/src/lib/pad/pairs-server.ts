import "server-only";
import { PublicKey } from "@solana/web3.js";
import { book, type Get, unread } from "../book";
import { OURS, readRows, solNow } from "../now-price";
import { readCoins } from "../ours-read";
import { priceReads } from "../price-read";
import { priceOf } from "../pump";
import { charged } from "../pump-read";
import { SETTINGS } from "../pump-trade";
import { feeOver } from "../pump-way";
import { SOL_MINT, type Token, USDC_MINT } from "../token";
import { facts } from "../token-facts";
import { type Born, bornWith, pairsIn, rateOf } from "./pair-read";
import { QUOTES } from "./pump";
import { capsOf, CURVE, type PairTerms, reachOf, sidesOf } from "./terms";

// What a new coin can be paired with, and what that means for it. Which tokens there are stands on the chain, in the settings of
// pump.fun. What they cost comes from our own engine.

/** So many tokens are named in one question, and so many get their price in one. */
const [NAMED, PRICED] = [100, 64];
/** Pump.fun changes its list once in a while, and prices move. */
const LIST_MS = 30_000;

const pages = <T>(all: T[], size: number) => Array.from({ length: Math.ceil(all.length / size) }, (_, i) => all.slice(i * size, (i + 1) * size));
const inDollars = (units: number, decimals: number, price: number) => (units / 10 ** decimals) * price;

/** The name of a token stays what it is. One that has only its address so far is asked for again. */
const names = new Map<string, Token>();
const nameless = (mint: string) => names.get(mint)?.symbol.includes("…") ?? true;
async function named(mints: string[]): Promise<void> {
  for (const some of pages(mints.filter(nameless), NAMED)) {
    for (const [mint, token] of await facts(some)) names.set(mint, token);
  }
}

/** Dollars for each of these tokens, as far as our engine knows it. */
async function priced(mints: string[]): Promise<Map<string, number>> {
  const prices = new Map([[USDC_MINT, 1]]);
  let sol: number | null = null;
  const said = await Promise.all(pages(mints.filter((mint) => mint !== SOL_MINT && mint !== USDC_MINT), PRICED).map((some) => readRows(`/market/of/${some.join(",")}`, 20).catch(() => null)));
  for (const page of said) {
    const read = page ? readCoins(JSON.parse(page)) : null;
    sol ||= read?.sol ?? null;
    for (const { market } of read?.coins ?? []) if (market.price) prices.set(market.mint, market.price);
  }
  sol ||= await solNow();
  if (!sol) throw new Error("Nobody knows what a SOL costs right now.");
  return prices.set(SOL_MINT, sol);
}

interface List {
  /** SOL, USDC, and then pump.fun's list, in its order. */
  terms: PairTerms[];
  sol: number;
  /** Dollars for one of them, null for a token that is none of them. */
  priceOf: (mint: string) => number | null;
}

async function readList(get: Get): Promise<List> {
  const still = [SETTINGS.curve, SETTINGS.curveFees, QUOTES];
  const [settings, curveFees, quotes] = await get(still, still);
  if (!settings || !curveFees || !quotes) throw unread();
  const [fees, rate, pairs] = [book(curveFees), rateOf(settings), pairsIn(settings, quotes)];
  const mints = [...pairs.keys()];
  const [prices] = await Promise.all([priced(mints), named(mints)]);
  const known = mints.flatMap((mint) => (names.has(mint) ? [{ token: names.get(mint)!, ...pairs.get(mint)! }] : []));
  // Pump.fun gives every token of its list the same start in dollars. Where our engine has no price, that says what one costs.
  const worths = known.flatMap(({ token, start, listed }) => (listed && prices.has(token.mint) ? [inDollars(Number(start), token.decimals, prices.get(token.mint)!)] : [])).sort((a, b) => a - b);
  const usual = worths.length ? worths[worths.length >> 1] : null;
  for (const { token, start } of known) if (!prices.has(token.mint) && usual) prices.set(token.mint, usual / (Number(start) / 10 ** token.decimals));

  const sol = prices.get(SOL_MINT)!;
  const terms = known.map(({ token: { mint, symbol, name, decimals }, start, listed }): PairTerms => {
    const caps = capsOf(start);
    const rates = charged(fees, mint, BigInt(Math.floor(caps.start)));
    const creator = (listed && rate) || rates.creator;
    const price = prices.get(mint);
    const reach = price ? reachOf([[Number(CURVE.counts), inDollars(Number(start), decimals, price)]], (rates.house + creator) / 10_000, sol) : { most: 0, half: 1 };
    return { mint, symbol, name, fee: creator / 10_000, start: price ? inDollars(caps.start, decimals, price) : null, bond: price ? inDollars(caps.bond, decimals, price) : null, ...reach };
  });
  return { terms, sol, priceOf: (mint) => prices.get(mint) ?? null };
}

/** One list for everybody who asks within a while. What fails is not kept. */
let last: { until: number; list: Promise<List> } | null = null;
function list(): Promise<List> {
  if (!last || last.until < Date.now()) {
    const made = { until: Date.now() + LIST_MS, list: readList(priceReads().get) };
    made.list.catch(() => last === made && (last = null));
    last = made;
  }
  return last.list;
}

/** What a new coin with this pair is like, and what whoever launches it has to know. Throws `Unfit` if pump.fun does not take it. */
export async function pairOf(mint: string): Promise<{ pair: PairTerms; born: Born }> {
  const [born, { sol, priceOf: priceIn, terms }] = await Promise.all([bornWith(new PublicKey(mint), priceReads().get), list()]);
  const { coin, fee } = born;
  const plain = terms.find((one) => one.mint === mint);
  const way = [coin, ...(coin.under ?? [])];
  const end = way.at(-1)!.quote;
  const root = priceIn(end.mint);
  // From the token at the bottom up to the pair, each at the price that it has right now.
  const price = root && way.slice(1).reduce<number | null>((dollars, rung) => dollars && dollars * (priceOf(rung) ?? 0), root);
  if (!price) {
    if (plain) return { pair: plain, born };
    throw unread();
  }
  await named([mint]);
  const token = names.get(mint);
  if (!token) throw unread();
  const caps = capsOf(BigInt(coin.curve!.quote));
  return {
    pair: {
      mint,
      symbol: token.symbol,
      name: token.name,
      fee: (fee || coin.rates.creator) / 10_000,
      start: inDollars(caps.start, coin.quote.decimals, price),
      bond: inDollars(caps.bond, coin.quote.decimals, price),
      ...reachOf(way.map(sidesOf), feeOver(way), (sol / root) * 10 ** end.decimals),
    },
    born,
  };
}

/** Everything that stands in the form without looking for it: our own coin, SOL, USDC, and the tokens of pump.fun's list. */
export async function pairs(): Promise<PairTerms[]> {
  const [{ terms }, { pair }] = await Promise.all([list(), pairOf(OURS)]);
  return [pair, ...terms.filter(({ mint }) => mint !== OURS)];
}
