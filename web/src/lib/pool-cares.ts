import { askRpc } from "./ask-rpc.ts";
import { offMarket } from "./off-market.ts";
import { percent, type Token } from "./token.ts";

// What somebody should know before he puts anything into a pool.

/** From here on a price is said to be off the market. It costs whoever fills the pool less than a swap would: a thousandth here, a
 *  twentieth where a price is half of what it should be, and almost half where it is a tenth of it. */
const OFF = 0.1;

/** How far the price of a pool is off the market, by all that it has of its two tokens and by what they cost in dollars. It makes no
 *  difference in which direction: one of the two goes too cheap, and that is paid by whoever put it in. */
export function poolOff(a: Token, b: Token, has: readonly [bigint, bigint], [costA, costB]: readonly (number | null)[]): number | null {
  if (!has[0] || !has[1]) return null;
  const off = offMarket({ from: a, to: b, pays: has[0], out: has[1], impact: 0, fee: 0 }, costA ?? null, costB ?? null);
  return off === null ? null : off < 0 ? 1 - 1 / (1 - off) : off;
}

/** Whether somebody can freeze accounts of a token, a vault as well, by the account of its mint. Null if it is none. */
export function canFreeze(mint: { data: [string, string] } | null): boolean | null {
  const bytes = mint ? atob(mint.data[0]) : "";
  return bytes.length < 82 ? null : bytes.charCodeAt(46) === 1;
}

/** Those of these tokens that somebody can freeze. */
export async function freezable(mints: string[]): Promise<string[]> {
  const { result, problem } = await askRpc("getMultipleAccounts", [mints, { encoding: "base64" }]);
  const accounts = (result as { value?: ({ data: [string, string] } | null)[] } | undefined)?.value;
  if (!accounts) throw new Error(problem ?? "There is no answer.");
  return mints.filter((_, i) => canFreeze(accounts[i]));
}

/** A sentence for each of the two that is so. `symbols` are those of the tokens that somebody can freeze. */
export const caresOf = (off: number | null, symbols: string[]): { price?: string; freeze?: string } => ({
  ...(off !== null && off >= OFF && { price: `This price is ${percent(off)} worse than the market.` }),
  ...(symbols.length > 0 && { freeze: `The ${symbols.length > 1 ? "makers" : "maker"} of ${symbols.join(" and ")} can freeze this pool.` }),
});
