import "server-only";
import { COIN } from "./addresses";
import { pictureOf } from "./picture";
import { SOL_MINT, type Token, USDC_MINT } from "./token";

// The tokens that everybody finds without searching. What they are called does not depend on anybody's answer, so the window
// lists all of them even while none of our servers can be reached.

const ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const BLOOD_MINT = process.env.COIN && ADDRESS.test(process.env.COIN) ? process.env.COIN : COIN;

const known = (mint: string, symbol: string, name: string, decimals: number, newer = false, price: number | null = null): Token => ({ mint, symbol, name, image: pictureOf(mint), decimals, newer, price });

export const KNOWN_TOKENS: readonly Token[] = [
  known(SOL_MINT, "SOL", "Solana", 9),
  known(USDC_MINT, "USDC", "USD Coin", 6, false, 1),
  known("Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", "USDT", "Tether USD", 6, false, 1),
  known("cbbtcf3aa214zXHbiAZQwf4122FBYbraNdFqgw4iMij", "cbBTC", "Coinbase Wrapped BTC", 8),
  known("JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN", "JUP", "Jupiter", 6),
  known("DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263", "BONK", "Bonk", 5),
  known("EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm", "WIF", "dogwifhat", 6),
  known("2zMMhcVQEXDtdE6vsFS7S7D5oUodfJHE8vd1gnBouauv", "PENGU", "Pudgy Penguins", 6),
  known("6p6xgHyF7AeE6TZkSmFsko444wqoP15icUSqi2jfGiPN", "TRUMP", "OFFICIAL TRUMP", 6),
  known("pumpCmXqMfrsAkQ5r49WcJnRayYRqmXz6ae8H7H9Dfn", "PUMP", "Pump", 6, true),
  known("9BB6NFEcjBCtnNLFko2FqVQBq8HHM13kCyYcdQbgpump", "FARTCOIN", "Fartcoin", 6),
  known(BLOOD_MINT, "$BLOOD", "Blood", 6, true),
];

export const knownToken = (mint: string): Token | undefined => KNOWN_TOKENS.find((token) => token.mint === mint);
