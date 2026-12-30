import { SOL_MINT, USDC_MINT } from "./token.ts";

// Where the pictures of coins are. What the maker of a coin wrote down leads to strangers. Our server looks there, once, and
// nobody who opens a page of this site ever has to.

/** These are files of this site: the chain has no picture of SOL and of the dollars, and $BLOOD has our own logo. */
export const OWN_LOGOS: ReadonlyMap<string, string> = new Map([
  [SOL_MINT, "/tokens/sol.svg"],
  [USDC_MINT, "/tokens/usdc.svg"],
  ["Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", "/tokens/usdt.svg"],
  ["SNKYX2Lf3g146FMDXri48Cqi9cWi3SStbno74Ndpump", "/tokens/logobloodclient.png"],
]);

/** The address of a coin's picture, the same on every page. */
export const pictureOf = (mint: string): string => OWN_LOGOS.get(mint) ?? `/api/coin-image/${mint}`;
