import "server-only";
import { aboutOf } from "./about-server";
import { bloodGetMultipleAccounts } from "./blood-chain";
import { plain } from "./format";
import type { Market } from "./market";
import { readMarket } from "./node";
import { readCoins } from "./ours-read";
import { bytesOf } from "./rpc";
import { SOL_MINT, type Token, USDC_MINT } from "./token";
import { hydrateMintsViaSvmDas, parseJsonSafe, type SvmDasToken } from "./wallet-hybrid";

// Names, pictures and prices of tokens, resolved strictly Blood-First:
// 1. Built-in curated metadata for core Solana tokens (SOL via Blood node Pyth price; USDC/USDT $1 stablecoins) — 0 Jupiter, 0 RPC.
// 2. Blood SVM `/market/of/<mints>` for node-tracked coins (live prices, symbols, names).
// 3. Blood SVM Token DAS (`/market/rpc/asset/<mint>`), Blood State NVMe (`bloodGetMultipleAccounts`), and `aboutOf(mint)` metadata — 0 Jupiter, 0 RPC.
// 4. External Jupiter (`lite-api.jup.ag`) ONLY as a last-resort fallback for remaining mints still missing symbol, name, or live USD price.

const SEARCH = "https://lite-api.jup.ag/tokens/v2/search?query=";
const TOKEN_2022 = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
const PROGRAMS = ["TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", TOKEN_2022];
const USDT_MINT = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";
/** A price is asked for again after this long. */
const FRESH_MS = 20_000;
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
      image:
        "https://raw.githubusercontent.com/solana-labs/token-list/main/assets/mainnet/So11111111111111111111111111111111111111112/logo.png",
      fixedPrice: null,
    },
  ],
  [
    USDC_MINT,
    {
      symbol: "USDC",
      name: "USD Coin",
      decimals: 6,
      image:
        "https://raw.githubusercontent.com/solana-labs/token-list/main/assets/mainnet/EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v/logo.png",
      fixedPrice: 1,
    },
  ],
  [
    USDT_MINT,
    {
      symbol: "USDT",
      name: "Tether USD",
      decimals: 6,
      image:
        "https://raw.githubusercontent.com/solana-labs/token-list/main/assets/mainnet/Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB/logo.svg",
      fixedPrice: 1,
    },
  ],
]);

interface Listed {
  id: string;
  name: string;
  symbol: string;
  icon?: string | null;
  decimals: number;
  tokenProgram: string;
  usdPrice?: number | null;
}

/** `null` stands for an address that is no token. */
const known = new Map<string, { token: Token | null; at: number }>();

/** Only pictures that come over https from a named host: they are shown as they are. */
const picture = (url: unknown) => (typeof url === "string" && /^https:\/\/[^\s"'<>]+$/.test(url) && url.length < 600 ? url : null);

const text = (value: unknown, most: number) => (typeof value === "string" ? plain(value, most) : "");

const fallbackLabel = (mint: string) => `${mint.slice(0, 4)}…${mint.slice(-4)}`;

const isRealLabel = (value: string | null | undefined, mint: string): value is string =>
  typeof value === "string" && value.length > 0 && value !== "?" && value !== fallbackLabel(mint);

export const fromJupiter = (one: Listed): Token => ({
  mint: one.id,
  symbol: text(one.symbol, 14) || "?",
  // Nobody calls it "Wrapped SOL" here: it is wrapped and unwrapped on the way.
  name: one.id === SOL_MINT ? "Solana" : text(one.name, 40) || "?",
  image: picture(one.icon),
  decimals: one.decimals,
  newer: one.tokenProgram === TOKEN_2022,
  price: typeof one.usdPrice === "number" && one.usdPrice > 0 ? one.usdPrice : null,
});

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

async function fromChain(mints: string[]): Promise<Token[]> {
  const { value } = await bloodGetMultipleAccounts(mints);
  return value.flatMap((account, i) => {
    if (!account || !PROGRAMS.includes(account.owner)) return [];
    const bytes = bytesOf(account);
    // A mint is 82 bytes, or longer with the kind of account written behind the 165th.
    if (bytes.length !== 82 && !(bytes.length > 165 && bytes[165] === 1)) return [];
    const mint = mints[i];
    const named = bytes.length > 166 ? written(bytes) : null;
    const symbol = named?.symbol || fallbackLabel(mint);
    return [{ mint, symbol, name: named?.name || symbol, image: null, decimals: bytes[44], newer: account.owner === TOKEN_2022, price: null }];
  });
}

async function readOurCoins(path: string) {
  try {
    const body = await readMarket(path, 5);
    return body ? readCoins(JSON.parse(body)) : null;
  } catch {
    return null;
  }
}

/** What is known about each of these mints, at most a hundred. What is no mint is left out. */
export async function facts(mints: string[]): Promise<Map<string, Token>> {
  const now = Date.now();
  const old = [...new Set(mints)].filter((mint) => now - (known.get(mint)?.at ?? 0) > FRESH_MS).slice(0, 100);
  if (old.length) {
    const learn = (token: Token) => known.set(token.mint, { token, at: now });

    // Step 2 (batched with SOL price lookup): check Blood SVM `/market/of/<mints>` for tracked non-core coins.
    const nonCore = old.filter((mint) => !CORE_TOKENS.has(mint)).sort();
    const ourPage = nonCore.length ? await readOurCoins(`/market/of/${nonCore.join(",")}`) : null;
    let ourSol: number | null = ourPage?.sol ?? null;
    const oursByMint = new Map<string, Market>();
    for (const one of ourPage?.coins ?? []) {
      if (nonCore.includes(one.market.mint)) oursByMint.set(one.market.mint, one.market);
    }

    // Step 1: Resolve built-in curated core Solana tokens (SOL, USDC, USDT) with 0 Jupiter and 0 RPC.
    // SOL receives its live USD price from our Blood node via Pyth (`/market/of/` or `/market/new`).
    if (old.includes(SOL_MINT) && ourSol === null) {
      ourSol = (await readOurCoins("/market/new"))?.sol ?? null;
    }
    for (const mint of old) {
      const core = CORE_TOKENS.get(mint);
      if (!core) continue;
      const prior = known.get(mint)?.token;
      learn({
        mint,
        symbol: core.symbol,
        name: core.name,
        image: prior?.image ?? core.image,
        decimals: core.decimals,
        newer: false,
        price: core.fixedPrice ?? ourSol ?? prior?.price ?? null,
      });
    }

    // Step 3: For remaining non-core mints NOT in `/market/of/` (and newly seen Blood-node coins), check
    // Blood SVM Token DAS (`/market/rpc/asset/<mint>`), Blood State NVMe (`bloodGetMultipleAccounts`),
    // and our own `aboutOf(mint)` metadata BEFORE touching Jupiter.
    const remaining = old.filter((mint) => !CORE_TOKENS.has(mint) && !oursByMint.has(mint));
    const oursNeedChain = [...oursByMint.keys()].filter((mint) => !known.get(mint)?.token);
    const needDas = [...oursNeedChain, ...remaining];
    const dasByMint: Map<string, SvmDasToken> = needDas.length
      ? (
          await hydrateMintsViaSvmDas(needDas, async (mint) =>
            parseJsonSafe(await readMarket(`/market/rpc/asset/${mint}`, 10)),
          )
        ).dasByMint
      : new Map<string, SvmDasToken>();

    const needChainOurs = oursNeedChain.filter((mint) => !dasByMint.has(mint));
    const needChainRemaining = remaining.filter((mint) => !dasByMint.has(mint) && !known.get(mint)?.token);
    const needChain = [...needChainOurs, ...needChainRemaining];
    const chainByMint = new Map<string, Token>();
    let chainError: unknown = null;
    if (needChain.length) {
      try {
        for (const token of await fromChain(needChain)) chainByMint.set(token.mint, token);
      } catch (error) {
        chainError = error;
      }
    }

    // Hydrate logos and refined names/symbols from Blood node `/market/about/<mint>` + on-chain Token-2022/Metaplex metadata.
    const oursNeedAbout = [...oursByMint.keys()].filter((mint) => !known.get(mint)?.token?.image);
    const remainingNeedAbout = remaining.filter((mint) => {
      const prior = known.get(mint)?.token;
      const das = dasByMint.get(mint);
      const onChain = chainByMint.get(mint);
      if (!das && !onChain && !prior) return false;
      const hasImage = Boolean(prior?.image);
      const hasRealName = isRealLabel(das?.token.name, mint) || isRealLabel(onChain?.name, mint) || isRealLabel(prior?.name, mint);
      const hasRealSymbol = isRealLabel(das?.token.symbol, mint) || isRealLabel(onChain?.symbol, mint) || isRealLabel(prior?.symbol, mint);
      return !hasImage || !hasRealName || !hasRealSymbol;
    });
    const needAbout = [...oursNeedAbout, ...remainingNeedAbout].slice(0, 20);
    const aboutByMint = new Map<string, { name: string; symbol: string; image: string | null }>();
    if (needAbout.length) {
      await Promise.all(
        needAbout.map(async (mint) => {
          const about = await aboutOf(mint).catch(() => null);
          if (about) aboutByMint.set(mint, about);
        }),
      );
    }

    // Commit all Blood SVM `/market/of/` tracked coins (0 Jupiter).
    for (const [mint, market] of oursByMint) {
      const prior = known.get(mint)?.token ?? null;
      const das = dasByMint.get(mint);
      const onChain = chainByMint.get(mint);
      const about = aboutByMint.get(mint);
      const fallbackName = fallbackLabel(mint);
      const ourName = market.name !== fallbackName ? text(market.name, 40) : "";
      const ourSymbol = market.symbol !== fallbackName ? text(market.symbol, 14) : "";
      const dasName = das && das.token.name !== fallbackName ? das.token.name : "";
      const dasSymbol = das && das.token.symbol !== fallbackName ? das.token.symbol : "";
      learn({
        mint,
        symbol: ourSymbol || dasSymbol || text(about?.symbol, 14) || prior?.symbol || onChain?.symbol || fallbackName,
        name: ourName || dasName || text(about?.name, 40) || prior?.name || onChain?.name || ourSymbol || dasSymbol || fallbackName,
        image: prior?.image ?? about?.image ?? null,
        decimals: prior?.decimals ?? das?.token.decimals ?? onChain?.decimals ?? market.decimals,
        newer: prior?.newer ?? das?.token.newer ?? onChain?.newer ?? false,
        price: market.price ?? das?.token.price ?? prior?.price ?? null,
      });
    }

    // Resolve remaining non-core mints from Blood DAS + Blood State NVMe + aboutOf first;
    // collect only mints that still lack a real symbol, name, or fresh live USD price for Step 4 Jupiter fallback.
    const bloodResolved = new Map<string, Token>();
    const needJupiter: string[] = [];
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
        const freshPrice = das?.token.price ?? null;
        const token: Token = {
          mint,
          symbol,
          name,
          image: about?.image ?? prior?.image ?? null,
          decimals: das?.token.decimals ?? onChain?.decimals ?? prior!.decimals,
          newer: das?.token.newer ?? onChain?.newer ?? prior?.newer ?? false,
          price: freshPrice ?? prior?.price ?? null,
        };
        bloodResolved.set(mint, token);

        if (isRealLabel(symbol, mint) && isRealLabel(name, mint) && freshPrice !== null) {
          learn(token);
        } else {
          needJupiter.push(mint);
        }
      } else if (chainError !== null) {
        needJupiter.push(mint);
      } else {
        known.set(mint, { token: null, at: now });
      }
    }

    // Step 4: Last-resort Jupiter fallback ONLY for remaining mints still missing symbol/name/price after Blood layers.
    const jupiterLearned = new Set<string>();
    if (needJupiter.length) {
      const wanted = new Set(needJupiter);
      try {
        const answer = await fetch(SEARCH + needJupiter.join(","), { cache: "no-store", signal: AbortSignal.timeout(4_000) });
        if (answer.ok) {
          for (const one of (await answer.json()) as Listed[]) {
            if (!wanted.has(one.id)) continue;
            const jup = fromJupiter(one);
            const blood = bloodResolved.get(one.id);
            learn({
              mint: jup.mint,
              symbol: isRealLabel(jup.symbol, jup.mint) ? jup.symbol : (blood?.symbol ?? jup.symbol),
              name: isRealLabel(jup.name, jup.mint) ? jup.name : (blood?.name ?? jup.name),
              image: jup.image ?? blood?.image ?? null,
              decimals: blood?.decimals ?? jup.decimals,
              newer: blood?.newer ?? jup.newer,
              price: jup.price ?? blood?.price ?? null,
            });
            jupiterLearned.add(one.id);
          }
        }
      } catch {
        // Preserve Blood-resolved on-chain/DAS metadata below when external fallback is unreachable.
      }
    }

    let unresolvedAfterChainError = false;
    for (const mint of needJupiter) {
      if (jupiterLearned.has(mint)) continue;
      const blood = bloodResolved.get(mint);
      if (blood) learn(blood);
      else if (chainError !== null) unresolvedAfterChainError = true;
      else known.set(mint, { token: null, at: now });
    }
    if (unresolvedAfterChainError && chainError !== null) throw chainError;

    if (known.size > MOST) for (const mint of [...known.keys()].slice(0, known.size - MOST)) known.delete(mint);
  }
  return new Map(mints.flatMap((mint) => {
    const token = known.get(mint)?.token;
    return token ? [[mint, token] as const] : [];
  }));
}
