import "server-only";
import { aboutOf } from "./about-server";
import { bloodGetMultipleAccounts } from "./blood-chain";
import { plain } from "./format";
import { priceOf } from "./holders-read";
import type { Market } from "./market";
import { readPage } from "./market-page";
import { readMarket } from "./node";
import { coinInDollars, OURS, solNow } from "./now-price";
import { readCoins } from "./ours-read";
import { pictureOf } from "./picture";
import { bytesOf, RpcError } from "./rpc";
import { SOL_MINT, type Token, USDC_MINT } from "./token";
import { hydrateMintsViaSvmDas, parseJsonSafe, type SvmDasToken } from "./wallet-hybrid";

// Names, pictures and prices of tokens, resolved strictly from our own Blood node & state:
// 1. Built-in curated metadata for core Solana tokens (SOL via Blood node Pyth price; USDC/USDT $1 stablecoins).
// 2. Blood SVM `/market/of/<mints>` for node-tracked coins (live prices, symbols, names).
// 3. Blood SVM Token DAS (`/market/rpc/asset/<mint>`), Blood State NVMe (`bloodGetMultipleAccounts`), and the name on the chain.
// Strictly zero external APIs or third-party fallbacks.

const TOKEN_2022 = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
const PROGRAMS = ["TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", TOKEN_2022];
const USDT_MINT = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";
/** A price is asked for again after this long. */
const FRESH_MS = 20_000;
/** While nobody answers, the last price stands for a moment. After that there is none. */
const LAST_PRICE_MS = 120_000;
const MOST = 5_000;

interface CoreTokenSpec {
  symbol: string;
  name: string;
  decimals: number;
  image: string;
  /** Fixed USD price for canonical stablecoins; null for SOL (populated live from our Blood node). */
  fixedPrice: number | null;
}

const CORE_TOKENS: ReadonlyMap<string, CoreTokenSpec> = new Map([
  [
    SOL_MINT,
    {
      symbol: "SOL",
      name: "Solana",
      decimals: 9,
      image: pictureOf(SOL_MINT),
      fixedPrice: null,
    },
  ],
  [
    USDC_MINT,
    {
      symbol: "USDC",
      name: "USD Coin",
      decimals: 6,
      image: pictureOf(USDC_MINT),
      fixedPrice: 1,
    },
  ],
  [
    USDT_MINT,
    {
      symbol: "USDT",
      name: "Tether USD",
      decimals: 6,
      image: pictureOf(USDT_MINT),
      fixedPrice: 1,
    },
  ],
]);

/** `null` stands for an address that is no token. `priced` is when somebody last said what it costs. */
const known = new Map<string, { token: Token | null; at: number; priced: number }>();

const text = (value: unknown, most: number) => (typeof value === "string" ? plain(value, most) : "");

const fallbackLabel = (mint: string) => `${mint.slice(0, 4)}…${mint.slice(-4)}`;

const isRealLabel = (value: string | null | undefined, mint: string): value is string =>
  typeof value === "string" && value.length > 0 && value !== "?" && value !== fallbackLabel(mint);

/** The name inside a Token-2022 mint: extension 19 behind the 166 bytes that every such mint starts with. */
function written(bytes: Buffer): { name: string; symbol: string } | null {
  for (let at = 166; at + 4 <= bytes.length; ) {
    const [kind, length] = [bytes.readUInt16LE(at), bytes.readUInt16LE(at + 2)];
    if (kind === 0) return null;
    const end = at + 4 + length;
    if (end > bytes.length) return null;
    if (kind === 19) {
      // The update authority and the mint come first, then strings with their length in front.
      let next = at + 4 + 64;
      const string = () => {
        if (next + 4 > end) return "";
        const size = bytes.readUInt32LE(next);
        next += 4;
        if (next + size > end) return "";
        next += size;
        return bytes.toString("utf8", next - size, next);
      };
      return { name: text(string(), 40), symbol: text(string(), 14) };
    }
    at = end;
  }
  return null;
}

/** What the accounts of these mints say, and which of them nobody can read right now. */
async function fromChain(mints: string[]): Promise<{ tokens: Token[]; unread: string[] }> {
  const { value } = await bloodGetMultipleAccounts(mints, "once");
  const tokens = value.flatMap((account, i): Token[] => {
    if (!account || !PROGRAMS.includes(account.owner)) return [];
    const bytes = bytesOf(account);
    // A mint is 82 bytes, or longer with the kind of account written behind the 165th.
    if (bytes.length !== 82 && !(bytes.length > 165 && bytes[165] === 1)) return [];
    const mint = mints[i];
    const named = bytes.length > 166 ? written(bytes) : null;
    const symbol = named?.symbol || fallbackLabel(mint);
    return [{ mint, symbol, name: named?.name || symbol, image: pictureOf(mint), decimals: bytes[44], newer: account.owner === TOKEN_2022, price: null }];
  });
  return { tokens, unread: mints.filter((_, i) => value[i] === undefined) };
}

async function readOurCoins(path: string, seconds = 5) {
  try {
    const body = await readPage(path, seconds);
    return body ? readCoins(JSON.parse(body)) : null;
  } catch {
    return null;
  }
}

/** What a coin is called on its page, and what it costs there. */
export type Cost = Pick<Token, "symbol" | "name" | "price">;
/**
 * What these coins cost on their pages right now, the first hundred of them. A price of null means that nobody can tell, or that next to
 * nothing lies behind it, and a coin that is not in here has no page. What stands for a dollar or is SOL is left out.
 */
export async function costsOf(mints: readonly string[]): Promise<Map<string, Cost>> {
  const asked = [...new Set(mints)].filter((mint) => !CORE_TOKENS.has(mint)).slice(0, 100).sort();
  const page = asked.length ? await readOurCoins(`/market/of/${asked.join(",")}`, 2) : null;
  return new Map(page?.coins.map(({ market }) => [market.mint, { symbol: market.symbol, name: market.name, price: priceOf(market) }]));
}

/**
 * What is known about each of these mints, at most a hundred. What is no mint is left out, and so is one that nobody can read
 * right now. If that leaves nothing at all, this throws: nobody has said that there is no such token.
 */
export async function facts(mints: string[]): Promise<Map<string, Token>> {
  const now = Date.now();
  let unread: string[] = [];
  const old = [...new Set(mints)].filter((mint) => now - (known.get(mint)?.at ?? 0) > FRESH_MS).slice(0, 100);
  if (old.length) {
    /** Takes a token in. A price of undefined means that nobody has answered, and null that nobody knows it. */
    const learn = ({ price, ...token }: Omit<Token, "price"> & { price: number | null | undefined }) => {
      const before = known.get(token.mint);
      const lasting = price === undefined && before?.token && now - before.priced < LAST_PRICE_MS;
      known.set(token.mint, { token: { ...token, price: lasting ? before.token!.price : (price ?? null) }, at: now, priced: lasting ? before.priced : now });
    };

    // Step 2 (batched with SOL price lookup): check Blood SVM `/market/of/<mints>` for tracked non-core coins.
    const nonCore = old.filter((mint) => !CORE_TOKENS.has(mint)).sort();
    const ourPage = nonCore.length ? await readOurCoins(`/market/of/${nonCore.join(",")}`) : null;
    let ourSol: number | null = ourPage?.sol ?? null;
    const oursByMint = new Map<string, Market>();
    for (const one of ourPage?.coins ?? []) {
      if (nonCore.includes(one.market.mint)) oursByMint.set(one.market.mint, one.market);
    }

    // Step 1: Resolve built-in curated core Solana tokens (SOL, USDC, USDT) directly from our node.
    if (old.includes(SOL_MINT) && ourSol === null) {
      ourSol = (await readOurCoins("/market/new"))?.sol ?? (await solNow());
    }
    for (const mint of old) {
      const core = CORE_TOKENS.get(mint);
      if (!core) continue;
      const prior = known.get(mint)?.token;
      learn({
        mint,
        symbol: core.symbol,
        name: core.name,
        image: core.image,
        decimals: core.decimals,
        newer: false,
        price: core.fixedPrice ?? ourSol ?? undefined,
      });
    }

    // Step 3: For remaining non-core mints, resolve strictly via Blood State NVMe (`bloodGetMultipleAccounts`, all in one question),
    // Blood SVM Token DAS (one question for each), and on-chain `aboutOf(mint)` metadata.
    const remaining = old.filter((mint) => !CORE_TOKENS.has(mint) && !oursByMint.has(mint));
    const needChain = [...oursByMint.keys(), ...remaining].filter((mint) => !known.get(mint)?.token);
    const chainByMint = new Map<string, Token>();
    if (needChain.length) {
      const chain = await fromChain(needChain).catch(() => ({ tokens: [], unread: needChain }));
      for (const token of chain.tokens) chainByMint.set(token.mint, token);
      unread = chain.unread;
    }

    // The engine's other door knows what an account of it says, and what it costs where the first door was shut.
    const needDas = ourPage ? needChain.filter((mint) => !chainByMint.has(mint)) : remaining;
    const dasByMint: Map<string, SvmDasToken> = needDas.length
      ? (
          await hydrateMintsViaSvmDas(needDas, async (mint) =>
            parseJsonSafe(await readMarket(`/market/rpc/asset/${mint}`, 10)),
          )
        ).dasByMint
      : new Map<string, SvmDasToken>();

    // Hydrate names/symbols from Blood node `/market/about/<mint>` + on-chain Token-2022/Metaplex metadata.
    const oursNeedAbout = [...oursByMint].flatMap(([mint, { name, symbol }]) => (known.get(mint)?.token || (isRealLabel(name, mint) && isRealLabel(symbol, mint)) ? [] : [mint]));
    const remainingNeedAbout = remaining.filter((mint) => {
      const prior = known.get(mint)?.token;
      const das = dasByMint.get(mint);
      const onChain = chainByMint.get(mint);
      if (!das && !onChain && !prior) return false;
      const hasRealName = isRealLabel(das?.token.name, mint) || isRealLabel(onChain?.name, mint) || isRealLabel(prior?.name, mint);
      const hasRealSymbol = isRealLabel(das?.token.symbol, mint) || isRealLabel(onChain?.symbol, mint) || isRealLabel(prior?.symbol, mint);
      return !hasRealName || !hasRealSymbol;
    });
    const needAbout = [...oursNeedAbout, ...remainingNeedAbout].slice(0, 20);
    const aboutByMint = new Map<string, { name: string; symbol: string }>();
    if (needAbout.length) {
      await Promise.all(
        needAbout.map(async (mint) => {
          const about = await aboutOf(mint, { skipJson: true }).catch(() => null);
          if (about) aboutByMint.set(mint, about);
        }),
      );
    }

    // Commit all Blood SVM `/market/of/` tracked coins.
    for (const [mint, market] of oursByMint) {
      const prior = known.get(mint)?.token ?? null;
      const das = dasByMint.get(mint);
      const onChain = chainByMint.get(mint);
      const about = aboutByMint.get(mint);
      const fallbackName = fallbackLabel(mint);
      const ourName = market.name !== fallbackName ? text(market.name, 40) : "";
      const ourSymbol = market.symbol !== fallbackName ? text(market.symbol, 14) : "";
      const decimals = prior?.decimals ?? das?.token.decimals ?? onChain?.decimals ?? market.decimals;
      if (decimals === null) {
        // Without its digits an amount of it means nothing, so nobody can say anything about it right now.
        if (!unread.includes(mint)) unread.push(mint);
        continue;
      }
      const dasName = das && das.token.name !== fallbackName ? das.token.name : "";
      const dasSymbol = das && das.token.symbol !== fallbackName ? das.token.symbol : "";
      learn({
        mint,
        symbol: ourSymbol || dasSymbol || text(about?.symbol, 14) || prior?.symbol || onChain?.symbol || fallbackName,
        name: ourName || dasName || text(about?.name, 40) || prior?.name || onChain?.name || ourSymbol || dasSymbol || fallbackName,
        image: pictureOf(mint),
        decimals,
        newer: prior?.newer ?? das?.token.newer ?? onChain?.newer ?? false,
        price: market.elsewhere === null ? undefined : market.price,
      });
    }

    // Commit remaining non-core mints resolved from Blood DAS + Blood State NVMe + on-chain metadata.
    for (const mint of remaining) {
      const prior = known.get(mint)?.token ?? null;
      const das = dasByMint.get(mint);
      const onChain = chainByMint.get(mint);
      const about = aboutByMint.get(mint);

      if (das || onChain || prior) {
        const fallbackName = fallbackLabel(mint);
        const dasSymbol = das && isRealLabel(das.token.symbol, mint) ? das.token.symbol : "";
        const dasName = das && isRealLabel(das.token.name, mint) ? das.token.name : "";
        const aboutSymbol = text(about?.symbol, 14);
        const aboutName = text(about?.name, 40);
        const chainSymbol = onChain && isRealLabel(onChain.symbol, mint) ? onChain.symbol : "";
        const chainName = onChain && isRealLabel(onChain.name, mint) ? onChain.name : "";
        const priorSymbol = prior && isRealLabel(prior.symbol, mint) ? prior.symbol : "";
        const priorName = prior && isRealLabel(prior.name, mint) ? prior.name : "";

        const symbol = dasSymbol || aboutSymbol || chainSymbol || priorSymbol || fallbackName;
        const name = dasName || aboutName || chainName || priorName || symbol;
        // Without its price a token still has its name, and so have all the others.
        const freshPrice = das?.token.price ?? (mint === OURS ? (await coinInDollars(ourSol).catch(() => null))?.price : null);
        learn({
          mint,
          symbol,
          name,
          image: pictureOf(mint),
          decimals: das?.token.decimals ?? onChain?.decimals ?? prior!.decimals,
          newer: das?.token.newer ?? onChain?.newer ?? prior?.newer ?? false,
          price: freshPrice ?? (ourPage ? null : undefined),
        });
      } else if (!unread.includes(mint)) {
        known.set(mint, { token: null, at: now, priced: now });
      }
    }

    if (known.size > MOST) for (const mint of [...known.keys()].slice(0, known.size - MOST)) known.delete(mint);
  }
  const found = new Map(mints.flatMap((mint) => {
    const token = known.get(mint)?.token;
    return token ? [[mint, token] as const] : [];
  }));
  if (!found.size && unread.length) throw new RpcError("These tokens cannot be read right now");
  return found;
}
