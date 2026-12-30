import { lastGood } from "@/lib/last-good";
import { cardOf, type Launched, OWN, type PadCoin, type PadPage } from "@/lib/launchpad-read";
import { ourCoins, quietCoins } from "@/lib/launchpad-server";
import { OURS, readRows } from "@/lib/now-price";
import { readCoins } from "@/lib/ours-read";
import { isTooMuch } from "@/lib/pace";
import { ADDRESS, refuse } from "@/lib/rpc";

// The coins of the launchpad. Which ones there are says the chain, and their numbers come out of our own price engine.

export const dynamic = "force-dynamic";
export const preferredRegion = ["fra1", "cdg1", "lhr1"];

const MOST_REQUESTS = 180;
/** So many mints fit into one question: the engine has four kilobytes for all of it. */
const ONCE = 64;

/** The engine is away for a moment now and then. It is asked twice, and then what it said last stands for a while. After that the
 *  coins stand there without their numbers. */
const stands = lastGood<PadPage>(() => true);

/** One card for each of them. `alone` is how it is done when the engine says nothing at all. */
async function cards(some: Launched[], alone: boolean): Promise<PadCoin[]> {
  const page = await readRows(`/market/of/${some.map(({ mint }) => mint).join(",")}`, 3);
  if (!page && !alone) throw new Error("no answer");
  const coins = new Map(((page && readCoins(JSON.parse(page))?.coins) || []).map((coin) => [coin.market.mint, coin]));
  const quiet = await quietCoins(some.filter(({ mint }) => !coins.has(mint)));
  return some.map((launched) => (coins.has(launched.mint) ? cardOf(coins.get(launched.mint)!, launched) : quiet.get(launched.mint)!));
}

async function read(alone = false): Promise<PadPage> {
  const theirs = (await ourCoins()).filter(({ mint }) => ADDRESS.test(mint) && mint !== OURS);
  const coins = [{ ...OWN, mint: OURS }, ...new Map(theirs.map((coin) => [coin.mint, coin])).values()];
  const some = Array.from({ length: Math.ceil(coins.length / ONCE) }, (_, i) => coins.slice(i * ONCE, (i + 1) * ONCE));
  const all = (await Promise.all(some.map((these) => cards(these, alone)))).flat();
  const ours = all.find(({ mint }) => mint === OURS) ?? null;
  // The engine always knows our own coin. If it does not, it has only just begun, and knows nothing of the others either.
  if (!alone && ours?.cap == null) throw new Error("nothing known yet");
  return { ours, coins: all.filter(({ mint }) => mint !== OURS) };
}

export async function GET(request: Request) {
  if (isTooMuch(request, "launchpad", MOST_REQUESTS)) return refuse("Too much at once. Wait a minute.", 429);
  const page = await stands("", () => read().catch(() => read())).catch(() => read(true)).catch(() => null);
  if (!page) return refuse("The coins cannot be read right now.", 503);
  return Response.json(page, { headers: { "cache-control": "public, max-age=0, s-maxage=3, stale-while-revalidate=15" } });
}
