import type { Bank } from "@/lib/bank-types";
import { bloodGetTokenSupply } from "@/lib/blood-chain";
import type { Coin } from "@/lib/coin";
import { coinInDollars, OURS as MINT, readRows } from "@/lib/now-price";
import { readCoins } from "@/lib/ours-read";
import { pictureOf } from "@/lib/picture";
import { facts } from "@/lib/token-facts";

// Says whether the coin is launched and what it is worth. Strictly served from our own Blood Node
// (and optional configured Heart instance) with zero external third-party APIs.

export const dynamic = "force-dynamic";
export const preferredRegion = ["fra1", "cdg1", "lhr1"];

const HEART_URL = (process.env.HEART_URL ?? "").trim().replace(/\/+$/, "");
/** Milliseconds between two polls to our own node. */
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

const amount = (n: unknown) => (typeof n === "number" && Number.isFinite(n) && n > 0 ? n : 0);

/** Each answers the coin at MINT, or nothing. Queries 0-hop AMS Blood Node first. */
const SOURCES: (() => Promise<Coin | undefined>)[] = [
  async () => {
    if (!MINT) return;
    const body = await readRows(`/market/of/${MINT}`, 3);
    if (!body) return;
    const found = readCoins(JSON.parse(body))?.coins.find(({ market }) => market.mint === MINT);
    if (!found) return;
    const { market, full } = found;
    const bonded = Boolean(market.bonded || market.pool);
    return {
      mint: MINT,
      name: market.name,
      symbol: market.symbol,
      image: pictureOf(MINT),
      price: amount(market.price),
      cap: amount(market.cap),
      stage: bonded ? "pool" : "curve",
      progress: bonded ? 1 : market.curve !== null ? Math.min(market.curve / 100, 1) : null,
      change: full.includes("24h") ? market.stats["24h"].change : null,
    };
  },
  // The price engine is away. The chain still knows the coin.
  async () => {
    if (!MINT) return;
    const [now, { value: supply }, token] = await Promise.all([coinInDollars(null), bloodGetTokenSupply(MINT), facts([MINT]).then((all) => all.get(MINT))]);
    if (!now || !token) return;
    return {
      mint: MINT,
      name: token.name,
      symbol: token.symbol,
      image: pictureOf(MINT),
      price: now.price,
      cap: now.price * (Number(supply.amount) / 10 ** supply.decimals),
      stage: now.bonded ? "pool" : "curve",
      progress: now.bonded ? 1 : null,
      change: null,
    };
  },
  async () => {
    if (!HEART_URL) return;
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
    return {
      mint,
      name,
      symbol,
      stage,
      image: pictureOf(mint),
      price: amount(coin.price),
      cap: amount(coin.cap),
      progress: Math.min(amount(coin.progress), 1),
      change: null,
    };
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
  const keep = last ? "s-maxage=5, stale-while-revalidate=50" : "s-maxage=2, stale-while-revalidate=1";
  return Response.json({ coin: last }, { headers: { "cache-control": `public, max-age=0, ${keep}` } });
}
