import "server-only";
import { headers } from "next/headers";
import type { FirstLook } from "./brought";
import { candlesAt, FIRST, firstCut } from "./candles";
import { knock } from "./doors";
import { readCoins } from "./ours-read";
import { hasChart } from "./unread/merge";

/** What the page of a coin asks for first. It begins here and comes with the page, so that nobody waits for its scripts before the candles are
 *  on their way. What cannot be told is null, and then the page asks itself. */
export function firstLook(mint: string): FirstLook {
  const visitor = headers();
  const ask = async (address: string): Promise<string | null> => {
    const [status, text] = await knock(address.slice("/api/".length), new Headers(await visitor));
    return status === 200 ? text : null;
  };
  const row = ask(`/api/market/of/${mint}`).catch(() => null);
  const candles = row.then(async (text): Promise<[address: string, text: string] | null> => {
    const market = text ? readCoins(JSON.parse(text))?.coins[0]?.market : null;
    if (!market || !hasChart(market)) return null;
    const address = candlesAt(firstCut(market), FIRST);
    const said = await ask(address);
    return said ? [address, said] : null;
  });
  return { row, candles: candles.catch(() => null), trades: ask(`/api/market/trades/${mint}`).catch(() => null) };
}
