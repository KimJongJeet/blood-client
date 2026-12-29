// What the heart is told at its start, and the limits of docs/coin.md it keeps to.
import bs58 from "bs58";
import type { Coin } from "./types.ts";

export const DEFAULT_BLOOD_RPC = "https://bloodclient.app/api/rpc";
export const DEFAULT_NODE_URL = "https://plasmaclient-node.fly.dev";

export interface Settings {
  rpc: string;
  rpcs: string[];
  nodeUrl: string | null;
  /** The 64 bytes of the launch wallet's key. Without them the heart only watches. */
  secret: Uint8Array | null;
  wallet: string;
  coin: string;
  owner: string;
  /** The only thing that lets the heart send a transaction. */
  live: boolean;
  /** Maximum price-impact share per single buyback (default `SHARE`, overridable via `BUY_SHARE`). */
  share: number;
  port: number;
  host: string;
}

const OWNER = "87Ef24NgfZrKUJRPB7vtTk1wLsnHWumh4Ekx6RbcWPPs";

/** Between two looks, and between two searches while nobody launched the coin. Milliseconds, like all times here. */
export const LOOK = 10_000;
export const SEARCH = 1_000;
/** Between a move that landed and the next look. */
export const SOON = 2_000;
/** Longer than any transaction is on its way: its blockhash dies after 150 blocks, in a minute or a little more. */
export const QUIET = 150_000;
/** The longest rest after moves of one kind that came to nothing. Each of them can cost a network fee. */
export const LONGEST_REST = 1_800_000;
/** A move without an answer for this long never gets one. The heart starts over then. */
export const STUCK = 600_000;

/** One buy moves the price by this share at most, and at least `LEAST` of the fair amount has to arrive. */
export const SHARE = 0.1;
export const LEAST = 0.9;

/** Lamports that always stay for network fees. */
export const RESERVE = 20_000_000n;
/** Lamports a move leaves for its own network fee and for the accounts a first buy has to open. */
export const COSTS = 5_000_000n;
/** With fewer lamports than this nothing is sent. */
export const FUEL = 1_000_000n;

/** From how much on the heart moves. Dollars count for a coin that is paired with another coin than SOL. */
const FROM = {
  claim: { sol: 50_000_000n, dollars: 10 },
  buy: { sol: 100_000_000n, dollars: 20 },
};

// Wrapped SOL, and the address pump.fun writes for SOL that is not wrapped.
const SOL = new Set(["So11111111111111111111111111111111111111112", "11111111111111111111111111111111"]);
export const paysInSol = (coin: Coin): boolean => SOL.has(coin.quote.mint);

export type Limits = { claim: bigint; buy: bigint };

/** The limits in the smallest unit of the pair's coin, or null while its price is not known. */
export function limits(coin: Coin, usd: number): Limits | null {
  if (paysInSol(coin)) return { claim: FROM.claim.sol, buy: FROM.buy.sol };
  if (!(usd > 0)) return null;
  const units = (dollars: number) => BigInt(Math.round((dollars / usd) * 10 ** coin.quote.decimals));
  return { claim: units(FROM.claim.dollars), buy: units(FROM.buy.dollars) };
}

type Env = Record<string, string | undefined>;

function decode(text: string): Uint8Array | null {
  try {
    return bs58.decode(text);
  } catch {
    return null;
  }
}

function address(env: Env, name: string, fallback?: string): string {
  const text = env[name]?.trim() || fallback;
  if (!text) throw new Error(`${name} is missing.`);
  if (decode(text)?.length !== 32) throw new Error(`${name} is not a Solana address.`);
  return text;
}

const HTTP_URL = /^https?:\/\/\S+$/;
const LOOPBACK_URL = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::|\/|$)/i;

function isHttpUrl(url: string): boolean {
  return HTTP_URL.test(url) && URL.canParse(url);
}

function parseExplicitRpcs(env: Env): string[] {
  const listText = env.RPC_URLS?.trim();
  const singleText = env.RPC_URL?.trim();
  const raw = listText
    ? listText
        .split(",")
        .map((entry) => entry.trim())
        .filter(Boolean)
    : singleText
      ? [singleText]
      : [];
  if (listText && raw.length === 0) throw new Error("RPC_URL is not an address.");
  for (const url of raw) {
    if (!isHttpUrl(url)) throw new Error("RPC_URL is not an address.");
  }
  return [...new Set(raw)];
}

function parseNodeUrl(raw: string | undefined, fallback: string | null): string | null {
  const text = raw?.trim();
  if (!text) return fallback;
  if (/^(off|none)$/i.test(text)) return null;
  if (!isHttpUrl(text)) throw new Error("NODE_URL is not an address.");
  return text;
}

/** Reads the environment. What it throws never holds a secret. */
export function settings(env: Env): Settings {
  const explicit = parseExplicitRpcs(env);
  const loopbackOnly = explicit.length > 0 && explicit.every((url) => LOOPBACK_URL.test(url));
  const rpcs = explicit.length > 0 ? explicit : [DEFAULT_BLOOD_RPC];
  const rpc = rpcs[0] as string;
  const nodeUrl = parseNodeUrl(env.NODE_URL, loopbackOnly ? null : DEFAULT_NODE_URL);

  const text = env.HEART_KEY?.trim();
  const secret = text ? decode(text) : null;
  if (text && secret?.length !== 64) throw new Error("HEART_KEY is not a secret key in base58.");
  // The second half of the bytes is the address.
  const signer = secret ? bs58.encode(secret.subarray(32)) : undefined;
  const wallet = address(env, "HEART", signer);
  if (signer && signer !== wallet) throw new Error("HEART_KEY belongs to another wallet than HEART.");

  const owner = address(env, "OWNER", OWNER);
  if (owner === wallet) throw new Error("OWNER is the heart's own wallet.");
  const shareText = env.BUY_SHARE?.trim();
  const share = shareText ? Number(shareText) : SHARE;
  if (!Number.isFinite(share) || share <= 0 || share > 1) throw new Error("BUY_SHARE is not a share.");
  const port = Number(env.PORT?.trim() || 4780);
  if (!Number.isInteger(port) || port < 0 || port > 65_535) throw new Error("PORT is not a port.");

  return {
    rpc,
    rpcs,
    nodeUrl,
    secret,
    wallet,
    coin: address(env, "COIN"),
    owner,
    live: env.LIVE === "true" && secret !== null,
    share,
    port,
    host: env.HOST?.trim() || "127.0.0.1",
  };
}

/** Takes the secrets out of a line before anybody reads it: errors of an RPC library like to quote its address. */
export function discreet({ rpc, rpcs = [], secret }: Pick<Settings, "rpc" | "secret"> & { rpcs?: readonly string[] }): (line: string) => string {
  const urls = [...new Set([rpc, ...rpcs])];
  const queries = urls.flatMap((url) => {
    try {
      const parsed = new URL(url);
      const raw = parsed.search
        .slice(1)
        .split("&")
        .map((pair) => {
          const eq = pair.indexOf("=");
          return eq >= 0 ? pair.slice(eq + 1) : "";
        })
        .filter(Boolean);
      return [parsed.password, ...parsed.searchParams.values(), ...raw];
    } catch {
      return [];
    }
  });
  const words = [...new Set([secret && bs58.encode(secret), ...urls, ...queries])]
    .filter((word): word is string => !!word && word.length > 5)
    .sort((a, b) => b.length - a.length);
  return (line) =>
    words.reduce((text, word) => text.replaceAll(word, "(hidden)"), line).replace(/(api[-_]?key=)[^\s&"',)]+/gi, "$1(hidden)");
}
