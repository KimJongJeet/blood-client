import { aboutOf } from "@/lib/about-server";
import { COIN } from "@/lib/addresses";
import type { Bank } from "@/lib/bank-types";
import type { Coin } from "@/lib/coin";
import { readMarket } from "@/lib/node";
import { readCoins } from "@/lib/ours-read";

// Says whether the coin is launched and what it is worth. Our own Blood Node answers first at 0-hop AMS,
// followed by Heart and external metadata only when Blood Node is silent or has not seen the coin yet.

export const dynamic = "force-dynamic";
export const preferredRegion = ["fra1", "cdg1", "lhr1"];

/** The page can be tried out with another coin. */
const MINT = process.env.COIN ?? COIN;
const HEART_URL = process.env.HEART_URL ?? "http://127.0.0.1:4780";
/** Milliseconds between two looks. Jupiter answers 30 requests a minute to those who bring no key. */
const PACE = 2500;
/** Ignore heart bank snapshots older than this so stale prices fall through to Blood Node. */
const HEART_MAX_STALE_MS = 120_000;

let last: Coin | null = null;
let looked = 0;
let look: Promise<void> | undefined;

async function read<T>(url: string, patience: number): Promise<T> {
  const answer = await fetch(url, { cache: "no-store", signal: AbortSignal.timeout(patience) });
  if (!answer.ok) throw new Error(`${answer.status}`);
  return (await answer.json()) as T;
}

/** A picture's address comes from strangers: a plain https address, or none. */
function picture(address: string | null | undefined): string | null {
  const url = address ? URL.parse(address) : null;
  return url?.protocol === "https:" && !url.username && !url.password ? url.href : null;
}

const amount = (n: unknown) => (typeof n === "number" && Number.isFinite(n) && n > 0 ? n : 0);

type Token = { id: string; name: string; symbol: string; icon?: string; usdPrice?: number; mcap?: number; graduatedPool?: string };

/** Each answers the coin at MINT, or nothing. Queries 0-hop AMS Blood Node first. */
const SOURCES: (() => Promise<Coin | undefined>)[] = [
  async () => {
    if (!MINT) return;
    const body = await readMarket(`/market/of/${MINT}`, 3);
    if (!body) return;
    const market = readCoins(JSON.parse(body))?.coins.find(({ market }) => market.mint === MINT)?.market;
    if (!market) return;
    const bonded = Boolean(market.bonded || market.pool);
    const cachedImage = last?.mint === MINT ? last.image : null;
    const image = cachedImage ?? (await aboutOf(MINT).then((about) => about?.image ?? null, () => null));
    return {
      mint: MINT,
      name: market.name,
      symbol: market.symbol,
      image,
      price: amount(market.price),
      cap: amount(market.cap),
      stage: bonded ? "pool" : "curve",
      progress: bonded ? 1 : market.curve !== null ? Math.min(market.curve / 100, 1) : null,
    };
  },
  async () => {
    const { coin, at } = await read<Bank>(`${HEART_URL}/bank`, 1500);
    if (
      coin?.mint !== MINT ||
      typeof at !== "number" ||
      !Number.isFinite(at) ||
      Date.now() - at > HEART_MAX_STALE_MS
    ) {
      return;
    }
    const { mint, name, symbol, stage } = coin;
    return { mint, name, symbol, stage, image: picture(coin.image), price: amount(coin.price), cap: amount(coin.cap), progress: Math.min(amount(coin.progress), 1) };
  },
  async () => {
    const token = (await read<Token[]>(`https://api.jup.ag/tokens/v2/search?query=${MINT}`, 2500)).find(({ id }) => id === MINT);
    if (!token) return;
    const full = Boolean(token.graduatedPool);
    return { mint: MINT, name: token.name, symbol: token.symbol, image: picture(token.icon), price: amount(token.usdPrice), cap: amount(token.mcap), stage: full ? "pool" : "curve", progress: full ? 1 : null };
  },
];

async function ask() {
  for (const source of SOURCES) {
    const coin = await source().catch(() => undefined);
    if (!coin) continue;
    last = coin;
    return;
  }
}

export async function GET(): Promise<Response> {
  if (Date.now() - looked >= PACE) {
    looked = Date.now();
    look = ask();
  }
  await look;
  // The CDN hands one answer to everybody. While there is no coin it may be stale for one second only: a crowd still costs
  // one request, and somebody who is here alone gets a fresh answer every time.
  const keep = last ? "s-maxage=5, stale-while-revalidate=50" : "s-maxage=2, stale-while-revalidate=1";
  return Response.json({ coin: last }, { headers: { "cache-control": `public, max-age=0, ${keep}` } });
}
