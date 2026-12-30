import { aboutOf } from "@/lib/about-server";
import { plain } from "@/lib/format";
import { KNOWN_TOKENS } from "@/lib/known-tokens";
import { readPage } from "@/lib/market-page";
import { type Ours, readCoins } from "@/lib/ours-read";
import { isTooMuch } from "@/lib/pace";
import { inTime } from "@/lib/patience";
import { pictureOf } from "@/lib/picture";
import { ADDRESS, refuse } from "@/lib/rpc";
import { SOL_MINT, type Token } from "@/lib/token";
import { facts } from "@/lib/token-facts";

export const dynamic = "force-dynamic";

const MAX_QUERY_LEN = 64;
const MAX_RESULTS = 20;
const ABOUT_HYDRATE_LIMIT = 6;
const ABOUT_TIMEOUT_MS = 1_500;
const CORE_FACTS_TIMEOUT_MS = 2_500;

const CORE_BY_MINT = new Map<string, { token: Token; order: number }>(
  KNOWN_TOKENS.map((token, order) => [token.mint, { token, order }]),
);

type SearchSource = "blood-svm";

interface SearchCandidate {
  token: Token;
  /** Whether it is known how many digits it has. */
  counted: boolean;
  exactSymbol: boolean;
  prefixSymbol: boolean;
  isCore: boolean;
  coreOrder: number;
  cap: number;
  liquidity: number;
}

function normalizeToken(token: Token): Token {
  return {
    ...token,
    name: token.mint === SOL_MINT ? "Solana" : token.name,
    image: pictureOf(token.mint),
    price: typeof token.price === "number" && Number.isFinite(token.price) && token.price > 0 ? token.price : null,
  };
}

function tokenFromOurs(one: Ours): Token {
  const { market } = one;
  return normalizeToken({
    mint: market.mint,
    symbol: plain(market.symbol, 14) || "?",
    name: market.mint === SOL_MINT ? "Solana" : plain(market.name, 40) || "?",
    image: pictureOf(market.mint),
    decimals: market.decimals ?? 0,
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

function respond(
  tokens: Token[],
  source: SearchSource,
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
        "X-Blood-Latency-Ms": String(latencyMs),
      },
    },
  );
}

/**
 * Token search backed strictly by our own Blood SVM `/market/find/<q>` and Level 3 Blood State NVMe.
 *
 * Tier 1: Exact Base58 mint address resolved via `facts([q])` (Blood SVM `/market/of/`, Blood State NVMe).
 * Tier 2: Curated core Solana tokens + Blood SVM `/market/find/<q>` across all live node-tracked coins,
 *         with 0-RPC name hydration for the top 6 results.
 * Returns an empty list when there is no match, and an error when nobody could be asked — zero external third-party APIs.
 */
export async function GET(request: Request): Promise<Response> {
  const startedAt = performance.now();
  if (isTooMuch(request, "token-search", 180)) {
    return refuse("Too much at once. Wait a minute.", 429);
  }

  const { searchParams } = new URL(request.url);
  const q = plain(searchParams.get("q") ?? "", MAX_QUERY_LEN);
  if (!q) {
    return respond([], "blood-svm", 30, startedAt);
  }

  // Tier 1: Exact Base58 mint address via Blood-only `facts([q])`.
  if (ADDRESS.test(q)) {
    let resolved: Token | null = null;
    let unread = false;
    try {
      resolved = (await facts([q])).get(q) ?? null;
    } catch {
      unread = true;
    }
    if (!resolved) {
      resolved = CORE_BY_MINT.get(q)?.token ?? null;
    }
    if (!resolved && unread) return refuse("The token cannot be read right now.", 502);
    return respond(resolved ? [normalizeToken(resolved)] : [], "blood-svm", 10, startedAt);
  }

  // Tier 2: Curated core tokens + Blood SVM `/market/find/<safe>` (zero external calls).
  const needle = q.toLowerCase();
  const needleBare = needle.startsWith("$") && needle.length > 1 ? needle.slice(1) : needle;
  const cleaned = q.replace(/[,/?#\\]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 60);
  const safe = cleaned.startsWith("$") && cleaned.length > 1 ? cleaned.slice(1).trim() : cleaned;
  const canQueryNode = safe.length > 0 && safe !== "." && safe !== "..";

  const matchedCore = KNOWN_TOKENS.filter((token) => {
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
      ? inTime(facts(matchedCore.map((token) => token.mint)), CORE_FACTS_TIMEOUT_MS, null)
      : null,
    canQueryNode
      ? readPage(`/market/find/${encodeURIComponent(safe)}`, 5).catch(() => undefined)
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
      image: core.image,
      decimals: live?.decimals ?? core.decimals,
      newer: live?.newer ?? core.newer,
      price: live?.price ?? core.price,
    });
    byMint.set(core.mint, {
      token,
      counted: true,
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
      // Preserve curated decimals and Token-2022 flag while refreshing live price and market cap from Blood SVM.
      if (mapped.price !== null) existing.token.price = mapped.price;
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
          })
        : mapped,
      counted: coreMeta !== undefined || one.market.decimals !== null,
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
    const best = ranked.slice(0, MAX_RESULTS);
    // How many digits a coin has that was not made on pump.fun only its mint says. Without them an amount of it means nothing.
    const uncounted = best.filter(({ counted }) => !counted);
    const mints = uncounted.length ? await inTime(facts(uncounted.map(({ token }) => token.mint)), CORE_FACTS_TIMEOUT_MS, null) : null;
    for (const entry of uncounted) {
      const said = mints?.get(entry.token.mint);
      if (!said) continue;
      [entry.token.decimals, entry.token.newer, entry.counted] = [said.decimals, said.newer, true];
    }
    const top = best.filter(({ counted }) => counted);
    const unnamed = top
      .filter(({ token }) => !isRealLabel(token.symbol, token.mint) || !isRealLabel(token.name, token.mint))
      .slice(0, ABOUT_HYDRATE_LIMIT);
    if (unnamed.length > 0) {
      await Promise.all(
        unnamed.map(async (entry) => {
          const about = await inTime(aboutOf(entry.token.mint, { skipChainRpc: true }), ABOUT_TIMEOUT_MS, null);
          if (!about) return;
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
      5,
      startedAt,
    );
  }

  if (canQueryNode && typeof findBody !== "string") return refuse("The search does not answer right now.", 502);
  return respond([], "blood-svm", 3, startedAt);
}
