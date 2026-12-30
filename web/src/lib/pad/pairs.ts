import { ask } from "../ask.ts";
import type { Born } from "./pair-read.ts";
import { type PairTerms, partOf } from "./terms.ts";

// What a new coin can be paired with, as the form asks for it.

export type { PairTerms } from "./terms.ts";

/** Every pair that anybody has asked for on this page. */
const known = new Map<string, PairTerms>();
const learn = (pair: PairTerms): PairTerms => (known.set(pair.mint, pair), pair);

/** Our own coin, SOL, USDC, and the tokens of pump.fun's list. */
export async function loadPairs(): Promise<PairTerms[]> {
  const { pairs } = await ask<{ pairs: PairTerms[] }>("/api/launchpad/pairs");
  return pairs.map(learn);
}

/** One pair, and what a coin with it starts with right now. */
export async function askPair(mint: string): Promise<{ pair: PairTerms; born: Born }> {
  const answer = await ask<{ pair: PairTerms; born: Born }>(`/api/launchpad/pairs/${mint}`);
  learn(answer.pair);
  return answer;
}

/** Any coin of pump.fun by its address. What pump.fun does not take as a pair is thrown, as one plain sentence. */
export const findPair = async (mint: string): Promise<PairTerms> => (await askPair(mint)).pair;

/** The part of all coins that a first buy of so much SOL brings, 0 for a pair that nobody has asked for yet. */
export function firstBuy(sol: number, pair: string): number {
  const terms = known.get(pair);
  return terms ? partOf(terms, sol) : 0;
}
