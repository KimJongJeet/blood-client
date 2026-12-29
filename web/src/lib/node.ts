import "server-only";

// The node's feed, read by this site's server so that browsers never talk to the node itself.

const NODE_URL = (process.env.NODE_URL ?? "http://127.0.0.1:4790").trim().replace(/\/+$/, "");
const STATE_URL = (process.env.STATE_URL ?? "").trim().replace(/\/+$/, "") || NODE_URL;
const SEND_KEY = (process.env.SEND_KEY ?? "").trim();

/** The last good answer of each page, served while the node restarts. */
const last = new Map<string, string>();
/** The last question for each page and how long its answer counts as new. An address with a question mark in it gets past the
 *  CDN, but no further than this. */
const asked = new Map<string, { until: number; answer: Promise<string | null> }>();
const marketAsked = new Map<string, { until: number; answer: Promise<string | null | undefined> }>();
const stateAsked = new Map<string, { until: number; answer: Promise<string | null> }>();
const MARKET_CACHE_MOST = 1_000;
const STATE_CACHE_MOST = 1_000;

const ask = (path: string) =>
  fetch(NODE_URL + path, { cache: "no-store", redirect: "error", signal: AbortSignal.timeout(3_000) });

async function look(path: string): Promise<string | null> {
  try {
    const answer = await ask(path);
    if (answer.ok) last.set(path, await answer.text());
  } catch {
    // The last good answer below stands in.
  }
  return last.get(path) ?? null;
}

/** A page of the node, asked for at most once in `seconds`. */
export function readNode(path: "/live" | "/nodes" | "/coins", seconds: number): Promise<string | null> {
  const before = asked.get(path);
  if (before && before.until > Date.now()) return before.answer;
  const answer = look(path);
  asked.set(path, { until: Date.now() + seconds * 1000, answer });
  return answer;
}

/** The page of a single coin: null if the node does not follow it, undefined if it cannot be reached. */
export async function readCoin(mint: string): Promise<string | null | undefined> {
  try {
    const answer = await ask(`/coin/${mint}`);
    if (answer.status === 404) return null;
    return answer.ok ? await answer.text() : undefined;
  } catch {
    return undefined;
  }
}

/** A page from the node's own price engine (`/market/...`), deduplicated across callers for `seconds`.
 *  Returns the JSON text on 200, null on 404, or undefined if unreachable / 503. */
export function readMarket(path: string, seconds: number): Promise<string | null | undefined> {
  const now = Date.now();
  const before = marketAsked.get(path);
  if (before && before.until > now) return before.answer;
  if (marketAsked.size >= MARKET_CACHE_MOST) {
    for (const [key, value] of marketAsked) if (value.until <= now || marketAsked.size >= MARKET_CACHE_MOST) marketAsked.delete(key);
  }
  const answer = (async (): Promise<string | null | undefined> => {
    try {
      const response = await ask(path);
      if (response.status === 404) return null;
      return response.ok ? await response.text() : undefined;
    } catch {
      return undefined;
    }
  })();
  marketAsked.set(path, { until: now + seconds * 1000, answer });
  answer.then((value) => {
    if (value === undefined && marketAsked.get(path)?.answer === answer) {
      marketAsked.delete(path);
    }
  });
  return answer;
}

/** Direct uncached POST to the node's `/market/...` RPC endpoints (batch accounts, statuses, simulate, seed).
 *  Attaches `x-send-key` when `SEND_KEY` is configured and returns the response text on 2xx, or `null` on failure. */
export async function postMarket(
  path: string,
  body: string | Uint8Array,
  timeoutMs = 3_000,
): Promise<string | null> {
  try {
    const headers: Record<string, string> = {
      "content-type": typeof body === "string" ? "text/plain; charset=utf-8" : "application/octet-stream",
    };
    if (SEND_KEY) headers["x-send-key"] = SEND_KEY;
    const payload: BodyInit = typeof body === "string" ? body : new Uint8Array(body);
    const response = await fetch(NODE_URL + path, {
      method: "POST",
      headers,
      body: payload,
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
    return response.ok ? await response.text() : null;
  } catch {
    return null;
  }
}

/** Reads a Level 3 Blood State NVMe endpoint (`/state/...`), deduplicated across callers for `seconds` when > 0.
 *  Silently returns `null` when `blood-state` is offline or restarting so `/api/rpc` never fails. */
export function readState(path: string, seconds = 0, timeoutMs = 2_500): Promise<string | null> {
  const fetchOnce = async (): Promise<string | null> => {
    try {
      const response = await fetch(STATE_URL + path, {
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
      return response.ok ? await response.text() : null;
    } catch {
      return null;
    }
  };

  if (seconds <= 0) return fetchOnce();

  const now = Date.now();
  const before = stateAsked.get(path);
  if (before && before.until > now) return before.answer;
  if (stateAsked.size >= STATE_CACHE_MOST) {
    for (const [key, value] of stateAsked) {
      if (value.until <= now || stateAsked.size >= STATE_CACHE_MOST) stateAsked.delete(key);
    }
  }
  const answer = fetchOnce();
  stateAsked.set(path, { until: now + seconds * 1000, answer });
  answer.then((value) => {
    if (value === null && stateAsked.get(path)?.answer === answer) {
      stateAsked.delete(path);
    }
  });
  return answer;
}

/** Direct uncached POST to Level 3 Blood State NVMe (`/state/accounts`, `/state/statuses`, `/state/seed`).
 *  Attaches `x-send-key` when `SEND_KEY` is configured and returns `null` silently on any error or restart. */
export async function postState(
  path: string,
  body: string | Uint8Array,
  timeoutMs = 2_500,
): Promise<string | null> {
  try {
    const contentType =
      typeof body === "string"
        ? body.trimStart().startsWith("{")
          ? "application/json; charset=utf-8"
          : "text/plain; charset=utf-8"
        : "application/octet-stream";
    const headers: Record<string, string> = { "content-type": contentType };
    if (SEND_KEY) headers["x-send-key"] = SEND_KEY;
    const payload: BodyInit = typeof body === "string" ? body : new Uint8Array(body);
    const response = await fetch(STATE_URL + path, {
      method: "POST",
      headers,
      body: payload,
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
    return response.ok ? await response.text() : null;
  } catch {
    return null;
  }
}

/** Answers a browser. `seconds` is how long the CDN may hand the same answer to everybody. */
export async function passOn(path: "/live" | "/nodes", seconds: number): Promise<Response> {
  const body = await readNode(path, seconds);
  return new Response(body ?? "null", {
    status: body ? 200 : 503,
    headers: {
      "content-type": "application/json",
      "cache-control": body ? `public, max-age=0, s-maxage=${seconds}, stale-while-revalidate=${seconds * 10}` : "no-store",
    },
  });
}
