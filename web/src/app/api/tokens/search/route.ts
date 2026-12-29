import { aboutOf } from "@/lib/about-server";
import { COIN } from "@/lib/addresses";
import { plain } from "@/lib/format";
import { readMarket } from "@/lib/node";
import { type Ours, readCoins } from "@/lib/ours-read";
import { isTooMuch } from "@/lib/pace";
import { ADDRESS, refuse } from "@/lib/rpc";
import { SOL_MINT, type Token, USDC_MINT } from "@/lib/token";
import { facts, fromJupiter } from "@/lib/token-facts";

export const dynamic = "force-dynamic";

const MAX_QUERY_LEN = 64;
const MAX_RESULTS = 20;
const ABOUT_HYDRATE_LIMIT = 6;
const ABOUT_TIMEOUT_MS = 1_500;
const CORE_FACTS_TIMEOUT_MS = 2_500;
const JUPITER_TIMEOUT_MS = 2_500;
const JUPITER_SEARCH = "https://lite-api.jup.ag/tokens/v2/search?query=";

const BLOOD_MINT = process.env.COIN && ADDRESS.test(process.env.COIN) ? process.env.COIN : COIN;

const CURATED_CORE: readonly Token[] = [
  {
    mint: SOL_MINT,
    symbol: "SOL",
    name: "Solana",
    image: "https://raw.githubusercontent.com/solana-labs/token-list/main/assets/mainnet/So11111111111111111111111111111111111111112/logo.png",
    decimals: 9,
    newer: false,
    price: null,
  },
  {
    mint: USDC_MINT,
    symbol: "USDC",
    name: "USD Coin",
    image: "https://raw.githubusercontent.com/solana-labs/token-list/main/assets/mainnet/EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v/logo.png",
    decimals: 6,
    newer: false,
    price: 1,
  },
  {
    mint: "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB",
    symbol: "USDT",
    name: "Tether USD",
    image: "https://raw.githubusercontent.com/solana-labs/token-list/main/assets/mainnet/Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB/logo.svg",
    decimals: 6,
    newer: false,
    price: 1,
  },
  {
    mint: "cbbtcf3aa214zXHbiAZQwf4122FBYbraNdFqgw4iMij",
    symbol: "cbBTC",
    name: "Coinbase Wrapped BTC",
    image: null,
    decimals: 8,
    newer: false,
    price: null,
  },
  {
    mint: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN",
    symbol: "JUP",
    name: "Jupiter",
    image: null,
    decimals: 6,
    newer: false,
    price: null,
  },
  {
    mint: "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263",
    symbol: "BONK",
    name: "Bonk",
    image: null,
    decimals: 5,
    newer: false,
    price: null,
  },
  {
    mint: "EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm",
    symbol: "WIF",
    name: "dogwifhat",
    image: null,
    decimals: 6,
    newer: false,
    price: null,
  },
  {
    mint: "2zMMhcVQEXDtdE6vsFS7S7D5oUodfJHE8vd1gnBouauv",
    symbol: "PENGU",
    name: "Pudgy Penguins",
    image: null,
    decimals: 6,
    newer: false,
    price: null,
  },
  {
    mint: "6p6xgHyF7AeE6TZkSmFsko444wqoP15icUSqi2jfGiPN",
    symbol: "TRUMP",
    name: "OFFICIAL TRUMP",
    image: null,
    decimals: 6,
    newer: false,
    price: null,
  },
  {
    mint: "pumpCmXqMfrsAkQ5r49WcJnRayYRqmXz6ae8H7H9Dfn",
    symbol: "PUMP",
    name: "Pump",
    image: null,
    decimals: 6,
    newer: true,
    price: null,
  },
  {
    mint: "9BB6NFEcjBCtnNLFko2FqVQBq8HHM13kCyYcdQbgpump",
    symbol: "FARTCOIN",
    name: "Fartcoin",
    image: null,
    decimals: 6,
    newer: false,
    price: null,
  },
  {
    mint: BLOOD_MINT,
    symbol: "$BLOOD",
    name: "Blood",
    image: null,
    decimals: 6,
    newer: true,
    price: null,
  },
];

const CORE_BY_MINT = new Map<string, { token: Token; order: number }>(
  CURATED_CORE.map((token, order) => [token.mint, { token, order }]),
);

type SearchSource = "blood-svm" | "jupiter-fallback";

interface SearchCandidate {
  token: Token;
  exactSymbol: boolean;
  prefixSymbol: boolean;
  isCore: boolean;
  coreOrder: number;
  cap: number;
  liquidity: number;
}

interface JupiterListed {
  id: string;
  name: string;
  symbol: string;
  icon?: string | null;
  decimals: number;
  tokenProgram: string;
  usdPrice?: number | null;
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise.catch(() => null),
    new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), ms);
    }),
  ]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

function normalizeToken(token: Token): Token {
  const core = CORE_BY_MINT.get(token.mint)?.token;
  return {
    ...token,
    name: token.mint === SOL_MINT ? "Solana" : token.name,
    image: token.image ?? core?.image ?? null,
    price: typeof token.price === "number" && Number.isFinite(token.price) && token.price > 0 ? token.price : null,
  };
}

function tokenFromOurs(one: Ours): Token {
  const { market } = one;
  return normalizeToken({
    mint: market.mint,
    symbol: plain(market.symbol, 14) || "?",
    name: market.mint === SOL_MINT ? "Solana" : plain(market.name, 40) || "?",
    image: market.icon,
    decimals: market.decimals,
    newer: market.newer ?? false,
    price: market.price,
  });
}

function isRealLabel(value: string | null | undefined, mint: string): value is string {
  if (typeof value !== "string" || value.length === 0 || value === "?") return false;
  return value !== `${mint.slice(0, 4)}…${mint.slice(-4)}`;
}

function isExactSymbolMatch(symbol: string, needle: string, needleBare: string): boolean {
  const sym = symbol.toLowerCase();
  const symBare = sym.replace(/^\$/, "");
  return sym === needle || symBare === needleBare;
}

function isPrefixSymbolMatch(symbol: string, needle: string, needleBare: string): boolean {
  const sym = symbol.toLowerCase();
  const symBare = sym.replace(/^\$/, "");
  return sym.startsWith(needle) || symBare.startsWith(needleBare);
}

function parseJupiterListed(item: unknown): JupiterListed | null {
  if (typeof item !== "object" || item === null || Array.isArray(item)) return null;
  const rec = item as Record<string, unknown>;
  if (typeof rec.id !== "string" || !ADDRESS.test(rec.id)) return null;
  if (
    typeof rec.decimals !== "number" ||
    !Number.isInteger(rec.decimals) ||
    rec.decimals < 0 ||
    rec.decimals > 18
  ) {
    return null;
  }
  return {
    id: rec.id,
    name: typeof rec.name === "string" ? rec.name : "",
    symbol: typeof rec.symbol === "string" ? rec.symbol : "",
    icon: typeof rec.icon === "string" ? rec.icon : null,
    decimals: rec.decimals,
    tokenProgram: typeof rec.tokenProgram === "string" ? rec.tokenProgram : "",
    usdPrice: typeof rec.usdPrice === "number" ? rec.usdPrice : null,
  };
}

function respond(
  tokens: Token[],
  source: SearchSource,
  jupiterCalls: 0 | 1,
  cacheSeconds: number,
  startedAt: number,
): Response {
  const latencyMs = Math.max(0, Math.round(performance.now() - startedAt));
  return Response.json(
    { tokens, source },
    {
      status: 200,
      headers: {
        "cache-control": `public, max-age=0, s-maxage=${cacheSeconds}, stale-while-revalidate=${cacheSeconds * 5}`,
        "X-Blood-Source": source,
        "X-Blood-Rpc-Calls": "0",
        "X-Blood-Jupiter-Calls": String(jupiterCalls),
        "X-Blood-Latency-Ms": String(latencyMs),
      },
    },
  );
}

/**
 * Zero-Jupiter-first token search backed by Blood SVM `/market/find/<q>` and Level 3 Blood State NVMe.
 *
 * Tier 1: Exact Base58 mint address resolved via `facts([q])` (Blood SVM `/market/of/`, DAS, NVMe).
 * Tier 2: Curated core Solana tokens + Blood SVM `/market/find/<q>` across all live node-tracked coins,
 *         with 0-RPC icon hydration for the top 6 results.
 * Tier 3: Last-resort Jupiter fallback strictly when Tier 2 finds 0 matches.
 */
export async function GET(request: Request): Promise<Response> {
  const startedAt = performance.now();
  if (isTooMuch(request, "token-search", 180)) {
    return refuse("Too much at once. Wait a minute.", 429);
  }

  const { searchParams } = new URL(request.url);
  const q = plain(searchParams.get("q") ?? "", MAX_QUERY_LEN);
  if (!q) {
    return respond([], "blood-svm", 0, 30, startedAt);
  }

  // Tier 1: Exact Base58 mint address via Blood-first `facts([q])`.
  if (ADDRESS.test(q)) {
    let resolved: Token | null = null;
    try {
      resolved = (await facts([q])).get(q) ?? null;
    } catch {
      resolved = null;
    }
    if (!resolved) {
      resolved = CORE_BY_MINT.get(q)?.token ?? null;
    }
    return respond(resolved ? [normalizeToken(resolved)] : [], "blood-svm", 0, 10, startedAt);
  }

  // Tier 2: Curated core tokens + Blood SVM `/market/find/<safe>` (0 Jupiter, 0 RPC).
  const needle = q.toLowerCase();
  const needleBare = needle.startsWith("$") && needle.length > 1 ? needle.slice(1) : needle;
  const cleaned = q.replace(/[,/?#\\]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 60);
  const safe = cleaned.startsWith("$") && cleaned.length > 1 ? cleaned.slice(1).trim() : cleaned;
  const canQueryNode = safe.length > 0 && safe !== "." && safe !== "..";

  const matchedCore = CURATED_CORE.filter((token) => {
    const sym = token.symbol.toLowerCase();
    const symBare = sym.replace(/^\$/, "");
    const name = token.name.toLowerCase();
    return (
      sym.includes(needle) ||
      symBare.includes(needleBare) ||
      name.includes(needle) ||
      name.includes(needleBare)
    );
  });

  const [coreFacts, findBody] = await Promise.all([
    matchedCore.length
      ? withTimeout(
          facts(matchedCore.map((token) => token.mint)),
          CORE_FACTS_TIMEOUT_MS,
        )
      : Promise.resolve(null),
    canQueryNode
      ? readMarket(`/market/find/${encodeURIComponent(safe)}`, 5).catch(() => undefined)
      : Promise.resolve(undefined),
  ]);

  let svmCoins: Ours[] = [];
  if (typeof findBody === "string" && findBody.length > 0) {
    try {
      const parsed = readCoins(JSON.parse(findBody));
      if (parsed?.coins.length) svmCoins = parsed.coins;
    } catch {
      // Ignore malformed Blood node response and continue with available matches.
    }
  }

  const byMint = new Map<string, SearchCandidate>();

  for (const core of matchedCore) {
    const live = coreFacts?.get(core.mint);
    const coreMeta = CORE_BY_MINT.get(core.mint);
    const symbol = live && isRealLabel(live.symbol, core.mint) ? live.symbol : core.symbol;
    const name =
      core.mint === SOL_MINT
        ? "Solana"
        : live && isRealLabel(live.name, core.mint)
          ? live.name
          : core.name;
    const token = normalizeToken({
      mint: core.mint,
      symbol,
      name,
      image: live?.image ?? core.image,
      decimals: live?.decimals ?? core.decimals,
      newer: live?.newer ?? core.newer,
      price: live?.price ?? core.price,
    });
    byMint.set(core.mint, {
      token,
      exactSymbol: isExactSymbolMatch(core.symbol, needle, needleBare) || isExactSymbolMatch(token.symbol, needle, needleBare),
      prefixSymbol: isPrefixSymbolMatch(core.symbol, needle, needleBare) || isPrefixSymbolMatch(token.symbol, needle, needleBare),
      isCore: true,
      coreOrder: coreMeta?.order ?? Number.MAX_SAFE_INTEGER,
      cap: 0,
      liquidity: 0,
    });
  }

  for (const one of svmCoins) {
    const mapped = tokenFromOurs(one);
    const cap = typeof one.market.cap === "number" && Number.isFinite(one.market.cap) ? one.market.cap : 0;
    const liquidity =
      typeof one.market.liquidity === "number" && Number.isFinite(one.market.liquidity)
        ? one.market.liquidity
        : 0;

    const existing = byMint.get(mapped.mint);
    if (existing) {
      // Preserve curated decimals, Token-2022 flag, and image while refreshing live price and market cap from Blood SVM.
      if (mapped.price !== null) existing.token.price = mapped.price;
      if (!existing.token.image && mapped.image) existing.token.image = mapped.image;
      if (cap > existing.cap) existing.cap = cap;
      if (liquidity > existing.liquidity) existing.liquidity = liquidity;
      existing.exactSymbol = existing.exactSymbol || isExactSymbolMatch(mapped.symbol, needle, needleBare);
      existing.prefixSymbol = existing.prefixSymbol || isPrefixSymbolMatch(mapped.symbol, needle, needleBare);
      continue;
    }

    const coreMeta = CORE_BY_MINT.get(mapped.mint);
    byMint.set(mapped.mint, {
      token: coreMeta
        ? normalizeToken({
            ...mapped,
            decimals: coreMeta.token.decimals,
            newer: coreMeta.token.newer,
            image: mapped.image ?? coreMeta.token.image,
          })
        : mapped,
      exactSymbol: isExactSymbolMatch(mapped.symbol, needle, needleBare),
      prefixSymbol: isPrefixSymbolMatch(mapped.symbol, needle, needleBare),
      isCore: coreMeta !== undefined,
      coreOrder: coreMeta?.order ?? Number.MAX_SAFE_INTEGER,
      cap,
      liquidity,
    });
  }

  const ranked = [...byMint.values()].sort((a, b) => {
    if (a.exactSymbol !== b.exactSymbol) return a.exactSymbol ? -1 : 1;
    if (a.exactSymbol && a.isCore !== b.isCore) return a.isCore ? -1 : 1;
    if (a.isCore !== b.isCore) return a.isCore ? -1 : 1;
    if (a.isCore && b.isCore) return a.coreOrder - b.coreOrder;
    if (b.cap !== a.cap) return b.cap - a.cap;
    if (b.liquidity !== a.liquidity) return b.liquidity - a.liquidity;
    if (a.prefixSymbol !== b.prefixSymbol) return a.prefixSymbol ? -1 : 1;
    return 0;
  });

  if (ranked.length > 0) {
    const top = ranked.slice(0, MAX_RESULTS);
    const missingIcons = top.filter((entry) => entry.token.image === null).slice(0, ABOUT_HYDRATE_LIMIT);
    if (missingIcons.length > 0) {
      await Promise.all(
        missingIcons.map(async (entry) => {
          const about = await withTimeout(
            aboutOf(entry.token.mint, { skipChainRpc: true }),
            ABOUT_TIMEOUT_MS,
          );
          if (!about) return;
          if (about.image) entry.token.image = about.image;
          if (!isRealLabel(entry.token.symbol, entry.token.mint) && about.symbol) {
            entry.token.symbol = plain(about.symbol, 14) || entry.token.symbol;
          }
          if (!isRealLabel(entry.token.name, entry.token.mint) && about.name) {
            entry.token.name = plain(about.name, 40) || entry.token.name;
          }
        }),
      );
    }

    return respond(
      top.map((entry) => entry.token),
      "blood-svm",
      0,
      5,
      startedAt,
    );
  }

  // Tier 3: Last-resort legacy Jupiter fallback strictly when Tier 2 returned 0 matches.
  try {
    const answer = await fetch(`${JUPITER_SEARCH}${encodeURIComponent(q)}`, {
      cache: "no-store",
      signal: AbortSignal.timeout(JUPITER_TIMEOUT_MS),
    });
    if (answer.ok) {
      const payload: unknown = await answer.json();
      const rows = Array.isArray(payload) ? payload : [];
      const seen = new Set<string>();
      const fallbackTokens: Token[] = [];
      for (const row of rows) {
        if (fallbackTokens.length >= MAX_RESULTS) break;
        const parsed = parseJupiterListed(row);
        if (!parsed || seen.has(parsed.id)) continue;
        seen.add(parsed.id);
        fallbackTokens.push(normalizeToken(fromJupiter(parsed)));
      }
      return respond(fallbackTokens, "jupiter-fallback", 1, 10, startedAt);
    }
  } catch {
    // Fallback unavailable or timed out; return empty list cleanly.
  }

  return respond([], "jupiter-fallback", 1, 3, startedAt);
}
