import "server-only";
import { aboutOf } from "./about-server";
import { plain } from "./format";
import type { Market } from "./market";
import { readMarket } from "./node";
import { readCoins } from "./ours-read";
import { type Account, bytesOf, rpc } from "./rpc";
import { SOL_MINT, type Token, USDC_MINT } from "./token";
import { hydrateMintsViaSvmDas, parseJsonSafe, type SvmDasToken } from "./wallet-hybrid";

// Names, pictures and prices of tokens. Coins tracked by our Blood node are read from our node first, Blood SVM Token
// DAS (`/market/rpc/asset/<mint>`) resolves decimals, Token-2022 flags, and metadata at 0 RPC, external metadata handles
// core tokens, and on-chain RPC mints stand in last.

const SEARCH = "https://lite-api.jup.ag/tokens/v2/search?query=";
const TOKEN_2022 = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
const PROGRAMS = ["TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", TOKEN_2022];
/** A price is asked for again after this long. */
const FRESH_MS = 20_000;
const MOST = 5_000;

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
    if (kind === 19) {
      // The update authority and the mint come first, then strings with their length in front.
      let next = at + 4 + 64;
      const string = () => {
        const size = bytes.readUInt32LE(next);
        next += 4 + size;
        return bytes.toString("utf8", next - size, next);
      };
      return { name: text(string(), 40), symbol: text(string(), 14) };
    }
    at += 4 + length;
  }
  return null;
}

async function fromChain(mints: string[]): Promise<Token[]> {
  const { value } = await rpc<{ value: (Account | null)[] }>("getMultipleAccounts", mints, { encoding: "base64" });
  return value.flatMap((account, i) => {
    if (!account || !PROGRAMS.includes(account.owner)) return [];
    const bytes = bytesOf(account);
    // A mint is 82 bytes, or longer with the kind of account written behind the 165th.
    if (bytes.length !== 82 && !(bytes.length > 165 && bytes[165] === 1)) return [];
    const mint = mints[i];
    const named = bytes.length > 166 ? written(bytes) : null;
    const symbol = named?.symbol || `${mint.slice(0, 4)}…${mint.slice(-4)}`;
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

    // Check our Blood node first for non-SOL/non-USDC mints so tracked coins get live prices without hitting Jupiter.
    const sorted = old.filter((mint) => mint !== SOL_MINT && mint !== USDC_MINT).sort();
    const ourPage = sorted.length ? await readOurCoins(`/market/of/${sorted.join(",")}`) : null;
    let ourSol: number | null = ourPage?.sol ?? null;
    const oursByMint = new Map<string, Market>();
    for (const one of ourPage?.coins ?? []) {
      if (sorted.includes(one.market.mint)) oursByMint.set(one.market.mint, one.market);
    }

    // Only query external metadata for mints our Blood node did not return (including core tokens like SOL/USDC).
    const needExternal = old.filter((mint) => !oursByMint.has(mint));
    const externalLearned = new Set<string>();
    if (needExternal.length) {
      try {
        const answer = await fetch(SEARCH + needExternal.join(","), { cache: "no-store", signal: AbortSignal.timeout(4_000) });
        if (answer.ok) {
          for (const one of (await answer.json()) as Listed[]) {
            if (!needExternal.includes(one.id)) continue;
            const token = fromJupiter(one);
            if (token.mint === SOL_MINT && token.price === null && ourSol !== null) token.price = ourSol;
            learn(token);
            externalLearned.add(one.id);
          }
        }
      } catch {
        // The chain still knows the decimals, and what was known before stands.
      }
    }

    // If SOL was requested and external metadata failed, fall back to our Blood node's live SOL price.
    if (old.includes(SOL_MINT) && !externalLearned.has(SOL_MINT)) {
      if (ourSol === null) ourSol = (await readOurCoins("/market/new"))?.sol ?? null;
      if (ourSol !== null) {
        const prior = known.get(SOL_MINT)?.token;
        learn({
          mint: SOL_MINT,
          symbol: "SOL",
          name: "Solana",
          image: prior?.image ?? null,
          decimals: 9,
          newer: false,
          price: ourSol,
        });
      }
    }

    // Check Blood SVM Token DAS (`/market/rpc/asset/<mint>`) first at 0 RPC for newly seen Blood-node coins and
    // unresolved mints to learn decimals, Token-2022 program, symbol, name, priceUsd, and uri before calling RPC.
    const oursNeedChain = [...oursByMint.keys()].filter((mint) => !known.get(mint)?.token);
    const strangers = needExternal.filter((mint) => !known.get(mint)?.token);
    const needDas = [...oursNeedChain, ...strangers];
    const dasByMint: Map<string, SvmDasToken> = needDas.length
      ? (
          await hydrateMintsViaSvmDas(needDas, async (mint) =>
            parseJsonSafe(await readMarket(`/market/rpc/asset/${mint}`, 10)),
          )
        ).dasByMint
      : new Map<string, SvmDasToken>();

    const needChainOurs = oursNeedChain.filter((mint) => !dasByMint.has(mint));
    const needChainStrangers = strangers.filter((mint) => !dasByMint.has(mint));
    const needChain = [...needChainOurs, ...needChainStrangers];
    const chainByMint = new Map<string, Token>();
    if (needChain.length) {
      try {
        for (const token of await fromChain(needChain)) chainByMint.set(token.mint, token);
      } catch (error) {
        if (needChainStrangers.length) throw error;
      }
    }

    // Resolve images (and refined names) from our own Blood node + on-chain metadata for any Blood-node coin lacking an image.
    const needAbout = [...oursByMint.keys()].filter((mint) => !known.get(mint)?.token?.image).slice(0, 20);
    const aboutByMint = new Map<string, { name: string; symbol: string; image: string | null }>();
    if (needAbout.length) {
      await Promise.all(
        needAbout.map(async (mint) => {
          const about = await aboutOf(mint).catch(() => null);
          if (about) aboutByMint.set(mint, about);
        }),
      );
    }

    for (const [mint, market] of oursByMint) {
      const prior = known.get(mint)?.token ?? null;
      const das = dasByMint.get(mint);
      const onChain = chainByMint.get(mint);
      const about = aboutByMint.get(mint);
      const fallbackName = `${mint.slice(0, 4)}…${mint.slice(-4)}`;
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

    for (const mint of strangers) {
      const das = dasByMint.get(mint);
      const onChain = chainByMint.get(mint);
      if (das) learn(das.token);
      else if (onChain) learn(onChain);
      else known.set(mint, { token: null, at: now });
    }
    if (known.size > MOST) for (const mint of [...known.keys()].slice(0, known.size - MOST)) known.delete(mint);
  }
  return new Map(mints.flatMap((mint) => {
    const token = known.get(mint)?.token;
    return token ? [[mint, token] as const] : [];
  }));
}
