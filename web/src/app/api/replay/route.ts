import { number, record, whole } from "@/lib/market-read";
import { readMarket } from "@/lib/node";
import { readCoins } from "@/lib/ours-read";
import { isTooMuch } from "@/lib/pace";
import { refuse } from "@/lib/rpc";

export const dynamic = "force-dynamic";

const MOST_REQUESTS = 180;
const MOST_RECENT = 12;

type ReplayCoin = {
  mint: string;
  symbol: string;
  name: string;
  price: number | null;
  cap: number | null;
  trades1m: number;
  made: number | null;
  bonded: number | null;
};

type ReplayPayload = {
  ready: boolean;
  slot: number;
  at: number;
  since: number;
  sol: number | null;
  blocks: number;
  seen: number;
  ran: number;
  /** Transactions run in an average block. Unlike the counters it does not fall when the engine starts anew. */
  perBlock: number;
  passed: number;
  coins: number;
  made: number;
  trades: number;
  venues: number;
  lastUs: number;
  meanUs: number;
  lateMs: number;
  recent: ReplayCoin[];
};

function parseJson(raw: string | null | undefined): unknown {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/** Public sanitized status of our Blood sBPF replay engine and its newest priced coins. */
export async function GET(request: Request) {
  if (isTooMuch(request, "replay", MOST_REQUESTS)) return refuse("Too much at once. Wait a minute.", 429);

  const [stateText, newText] = await Promise.all([readMarket("/market/state", 1), readMarket("/market/new", 2)]);
  const parsedState = parseJson(stateText);
  if (!parsedState || typeof parsedState !== "object" || Array.isArray(parsedState)) {
    return refuse("The trades cannot be read right now.", 503);
  }

  const state = record(parsedState);
  const parsedNew = readCoins(parseJson(newText));
  const rawSol = number(state.sol);
  const sol = rawSol && rawSol > 0 ? rawSol : (parsedNew?.sol ?? null);

  const recent: ReplayCoin[] = (parsedNew?.coins ?? [])
    .map(({ market }, index) => ({
      mint: market.mint,
      symbol: market.symbol,
      name: market.name,
      price: market.price,
      cap: market.cap,
      trades1m: (market.minute?.buys ?? 0) + (market.minute?.sells ?? 0),
      made: market.made,
      bonded: market.bonded,
      index,
    }))
    .sort((a, b) => {
      const pricedDiff = (b.price !== null ? 1 : 0) - (a.price !== null ? 1 : 0);
      if (pricedDiff !== 0) return pricedDiff;
      if (a.trades1m !== b.trades1m) return b.trades1m - a.trades1m;
      return a.index - b.index;
    })
    .slice(0, MOST_RECENT)
    .map(({ index: _, ...coin }) => coin);

  const [blocks, ran] = [whole(state.blocks) ?? 0, whole(state.ran) ?? 0];
  const payload: ReplayPayload = {
    ready: state.ready === true || state.ready === 1,
    slot: whole(state.slot) ?? 0,
    at: whole(state.at) ?? 0,
    since: whole(state.since) ?? 0,
    sol,
    blocks,
    seen: whole(state.seen) ?? 0,
    ran,
    perBlock: blocks > 0 ? Math.round(ran / blocks) : 0,
    passed: whole(state.passed) ?? 0,
    coins: whole(state.coins) ?? 0,
    made: whole(state.made) ?? 0,
    trades: whole(state.trades) ?? 0,
    venues: whole(state.venues) ?? 0,
    lastUs: whole(state.last_us) ?? whole(state.lastUs) ?? 0,
    meanUs: whole(state.mean_us) ?? whole(state.meanUs) ?? 0,
    lateMs: whole(state.late_ms) ?? whole(state.lateMs) ?? 0,
    recent,
  };

  return Response.json(payload, {
    status: 200,
    headers: {
      "cache-control": "public, max-age=0, s-maxage=1, stale-while-revalidate=5",
    },
  });
}
