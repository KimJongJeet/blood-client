import { lastGood } from "@/lib/last-good";
import { cardOf, type PadCoin, type PadPage } from "@/lib/launchpad-read";
import { ourCoins } from "@/lib/launchpad-server";
import { OURS, readRows } from "@/lib/now-price";
import { readCoins } from "@/lib/ours-read";
import { isTooMuch } from "@/lib/pace";
import { ADDRESS, refuse } from "@/lib/rpc";

// The coins of the launchpad with their numbers, all of them out of our own price engine.

export const dynamic = "force-dynamic";
export const preferredRegion = ["fra1", "cdg1", "lhr1"];

const MOST_REQUESTS = 180;
/** So many mints fit into one question: the engine has four kilobytes for all of it. */
const ONCE = 64;

/** The engine is away for a moment now and then. It is asked twice, and then what it said last stands for a while. */
const stands = lastGood<PadPage>(({ ours }) => ours !== null);

async function cards(mints: string[]): Promise<PadCoin[]> {
  const page = await readRows(`/market/of/${mints.join(",")}`, 3);
  if (!page) throw new Error("no answer");
  return (readCoins(JSON.parse(page))?.coins ?? []).map(cardOf);
}

async function read(): Promise<PadPage> {
  const mints = [...new Set([OURS, ...(await ourCoins()).filter((mint) => ADDRESS.test(mint))])];
  const some = Array.from({ length: Math.ceil(mints.length / ONCE) }, (_, i) => mints.slice(i * ONCE, (i + 1) * ONCE));
  const all = (await Promise.all(some.map(cards))).flat();
  return { ours: all.find(({ mint }) => mint === OURS) ?? null, coins: all.filter(({ mint }) => mint !== OURS) };
}

export async function GET(request: Request) {
  if (isTooMuch(request, "launchpad", MOST_REQUESTS)) return refuse("Too much at once. Wait a minute.", 429);
  const page = await stands("", () => read().catch(read)).catch(() => null);
  if (!page) return refuse("The coins cannot be read right now.", 503);
  return Response.json(page, { headers: { "cache-control": "public, max-age=0, s-maxage=3, stale-while-revalidate=15" } });
}
