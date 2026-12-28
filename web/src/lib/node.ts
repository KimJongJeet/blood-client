import "server-only";

// The node's feed, read by this site's server so that browsers never talk to the node itself.

const NODE_URL = process.env.NODE_URL ?? "http://127.0.0.1:4790";

/** The last good answer of each page, served while the node restarts. */
const last = new Map<string, string>();
/** The last question for each page and how long its answer counts as new. An address with a question mark in it gets past the
 *  CDN, but no further than this. */
const asked = new Map<string, { until: number; answer: Promise<string | null> }>();

const ask = (path: string) => fetch(NODE_URL + path, { cache: "no-store", signal: AbortSignal.timeout(3000) });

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
