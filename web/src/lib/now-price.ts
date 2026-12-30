import "server-only";
import { PublicKey } from "@solana/web3.js";
import { COIN } from "./addresses";
import { bloodReadQuoteAccounts } from "./blood-chain";
import { book } from "./book";
import { readMarket, readMarketPage } from "./node";
import { inTime } from "./patience";
import { priceReads } from "./price-read";
import { priceOf } from "./pump";
import { readCoin } from "./pump-read";
import { bytesOf } from "./rpc";
import { SOL_MINT, USDC_MINT } from "./token";
import { CLMM } from "./venue-trade";

// What SOL and our own coin cost right now. The engine has no price of a coin that it could not follow without a gap, and says
// so. For these two their pools are asked then, because half of the site is reckoned from them. Every other coin gets a dash.

/** The coin that this site is about. */
export const OURS = process.env.COIN ?? COIN;
/** The pool of SOL and USDC on Raydium with the most in it. The root of its price stands in the pool itself. */
const SOL_POOL = "3ucNos4NbumPLZNWztqGHNFFgkHeRMBQAVemeeomsUxv";
const [PACE_MS, PATIENCE_MS] = [2_500, 1_500];

/** What `read` says, asked at most once in a while and for everybody together. What fails or takes too long is null. */
function kept<T>(read: () => Promise<T | null>): () => Promise<T | null> {
  let last: { until: number; answer: Promise<T | null> } | undefined;
  return () => {
    if (!last || last.until < Date.now()) last = { until: Date.now() + PACE_MS, answer: read() };
    return inTime(last.answer, PATIENCE_MS, null);
  };
}

/** Dollars for a SOL, out of its pool. */
export const solNow = kept(async () => {
  const { value: [pool] } = await bloodReadQuoteAccounts([SOL_POOL]);
  if (pool?.owner !== CLMM.toBase58()) return null;
  const { key, u128 } = book({ data: bytesOf(pool) });
  if (key(73).toBase58() !== SOL_MINT || key(105).toBase58() !== USDC_MINT) return null;
  // SOL has nine decimals, and USDC six.
  return (Number(u128(253)) / 2 ** 64) ** 2 * 1_000 || null;
});

/** Our coin, out of its curve or its pool: what it costs and what is in there, in what it trades against, and the slot of that. */
export const coinNow = kept(async () => {
  const { get, origin } = priceReads();
  const coin = await readCoin(new PublicKey(OURS), get);
  const price = coin && priceOf(coin);
  if (!price) return null;
  const inside = Number(coin.curve ? coin.curve.raised : coin.pool!.quote) / 10 ** coin.quote.decimals;
  return { price, inside, quote: coin.quote.mint, bonded: !coin.curve, slot: Number(origin()["X-Blood-Slot"]) };
});

/** The same in dollars. `sol` is what the engine says that a SOL costs, if it knows. */
export async function coinInDollars(sol: number | null): Promise<{ price: number; inside: number; own: number; bonded: boolean; slot: number } | null> {
  const [coin, dollars] = await Promise.all([coinNow(), sol || solNow()]);
  const rate = coin?.quote === SOL_MINT ? dollars : coin?.quote === USDC_MINT ? 1 : null;
  return coin && rate ? { price: coin.price * rate, inside: coin.inside * rate, own: coin.price, bonded: coin.bonded, slot: coin.slot } : null;
}

/** Where a row of the engine has the price, in dollars and in what the coin trades against, the dollars in the pool, and until
 *  when and which slot the price was true. A row without the last two is of an engine that cannot tell. */
const [PRICE, OWN, INSIDE, TRUE_AT, TRUE_SLOT] = [4, 5, 7, 26, 27];

/**
 * A page of the engine with rows of coins, asked for at most once in `seconds`. If it has no price of now for our own coin, that
 * comes from the pool. With `stands` the last good page stands in while the engine is away.
 */
export async function readRows(path: string, seconds: number, stands = false): Promise<string | null | undefined> {
  const { text, old } = stands ? await readMarketPage(path, seconds) : { text: await readMarket(path, seconds), old: false };
  if (!text?.includes(OURS)) return text;
  try {
    const page = JSON.parse(text) as { sol?: unknown; rows?: unknown };
    const row = Array.isArray(page.rows) && (page.rows as unknown[]).find((one): one is unknown[] => Array.isArray(one) && one[0] === OURS);
    if (!row || (!old && row.length > TRUE_SLOT && row[PRICE] !== null)) return text;
    const now = await coinInDollars(!old && typeof page.sol === "number" ? page.sol : null);
    if (!now) return text;
    [row[PRICE], row[OWN], row[INSIDE]] = [now.price, now.own, now.inside];
    if (row.length > TRUE_SLOT) [row[TRUE_AT], row[TRUE_SLOT]] = [Math.floor(Date.now() / 1000), now.slot];
    return JSON.stringify(page);
  } catch {
    return text;
  }
}
