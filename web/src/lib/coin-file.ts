import "server-only";
import { lookup } from "node:dns/promises";
import { unstable_cache } from "next/cache";
import { allIpsPublic, readBoundedBytes, validateCoinImageUrl, waysTo } from "./coin-image";
import { twice } from "./patience";

// What the maker of a coin has put on somebody else's server: a file that says what the coin looks like and where its maker can be found, and
// the picture that it names. Most of them lie at the same few places, which turn everybody away who asks too often. So one question for the
// file is enough for all servers of the site, also for those that a publication starts anew, and what was read stays until it is read again.

const FILE_MAX_BYTES = 65_536;
/** How long a file may take, and after how long it is asked for once more. Some places need seconds for a new one. */
const [FILE_MS, LATE_MS] = [12_000, 2_500];
const MAX_REDIRECTS = 2;
const REDIRECTS = new Set([301, 302, 307, 308]);
/** A place that turns us away is left alone for as many seconds as it says, but not for longer than this, and for a moment if it says nothing. */
const [CLOSED, CLOSED_MOST] = [3, 60];
/** On IPFS and Arweave a file has its name from what stands in it, so there it never changes. */
const FIXED = /^https:\/\/([^/]+\/ipfs\/|arweave\.net\/[\w-]{43})/;
const [HOUR, DAY] = [3_600, 86_400];

/** What stands in such a file. Nobody has looked at it yet. */
export type CoinFile = Record<string, unknown>;

/** The places that have turned us away, and until when. */
const closed = new Map<string, number>();

async function assertPublicHostname(hostname: string): Promise<boolean> {
  try {
    const resolved = await lookup(hostname, { all: true, verbatim: true });
    return allIpsPublic(resolved.map((entry) => entry.address));
  } catch {
    return false;
  }
}

/**
 * Performs an SSRF-hardened HTTPS fetch with DNS public-IP validation on every hop,
 * manual redirect chasing (<= MAX_REDIRECTS), and strict response byte capping. The first address is one of `waysTo`.
 */
async function safeFetchBytes(initialUrl: string, maxBytes: number, timeoutMs: number): Promise<Uint8Array | null> {
  let current = initialUrl;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    let url: URL;
    try {
      url = new URL(current);
    } catch {
      return null;
    }

    if ((closed.get(url.hostname) ?? 0) > Date.now()) return null;
    if (!(await assertPublicHostname(url.hostname))) return null;

    let response: Response;
    try {
      response = await fetch(url.href, {
        redirect: "manual",
        cache: "no-store",
        signal: AbortSignal.timeout(timeoutMs),
        // Whoever asks Arweave for something special gets the way to the file in words, and not the file.
        headers: { accept: "*/*" },
      });
    } catch {
      return null;
    }

    if (REDIRECTS.has(response.status)) {
      const location = response.headers.get("location");
      await response.body?.cancel();
      if (!location || hop === MAX_REDIRECTS) return null;
      let nextRaw: string;
      try {
        nextRaw = new URL(location, url).href;
      } catch {
        return null;
      }
      const safeNext = validateCoinImageUrl(nextRaw);
      if (!safeNext) return null;
      current = safeNext;
      continue;
    }

    if (response.status === 429) closed.set(url.hostname, Date.now() + Math.min(Number(response.headers.get("retry-after")) || CLOSED, CLOSED_MOST) * 1000);
    if (!response.ok) {
      await response.body?.cancel();
      return null;
    }

    return readBoundedBytes(response, maxBytes);
  }

  return null;
}

/** The file at the address that somebody wrote down, or undefined. The first place that hands it out counts. */
export async function fetchFile(address: unknown, maxBytes: number): Promise<Uint8Array | undefined> {
  const ways = waysTo(address);
  let turn = 0;
  const ask = async (timeoutMs: number) => (await safeFetchBytes(ways[turn++ % ways.length], maxBytes, timeoutMs)) ?? undefined;
  return ways.length ? twice(ask, FILE_MS, LATE_MS) : undefined;
}

/** What fails is not kept: it leaves what was there before. */
async function read(address: string): Promise<CoinFile> {
  const bytes = await fetchFile(address, FILE_MAX_BYTES);
  const said: unknown = bytes && JSON.parse(new TextDecoder("utf-8").decode(bytes));
  if (typeof said !== "object" || said === null || Array.isArray(said)) throw new Error("Nobody hands out this file right now");
  return said as CoinFile;
}
/** The cache is searched by the text of the function, and that may look different after every build. */
const named = Object.assign(read, { toString: () => "coin-file" });
const [changing, fixed] = [HOUR, DAY].map((seconds) => unstable_cache(named, ["1"], { revalidate: seconds }));

const flying = new Map<string, Promise<CoinFile>>();

/** What the maker of a coin wrote into the file at this address. Null if nobody may ask there, and it throws if nobody can tell. */
export async function readCoinFile(address: unknown): Promise<CoinFile | null> {
  const [way] = waysTo(address);
  if (!way) return null;
  const uri = String(address).trim();
  const asked = flying.get(uri) ?? (FIXED.test(way) ? fixed : changing)(uri).finally(() => flying.delete(uri));
  flying.set(uri, asked);
  return asked;
}
