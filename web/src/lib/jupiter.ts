import { wait } from "./market-plan.ts";

// The way from the visitor's browser to Jupiter. The address its own site uses knows the most and comes first. If it is
// silent, the documented one answers: five questions in ten seconds for everybody on one line, the swap's quotes among them.

const DATA = "https://datapi.jup.ag/v1";

/** Something that may be asked, and is left alone for longer each time it fails. */
function door() {
  let [failed, until] = [0, 0];
  const open = () => Date.now() >= until;
  const hold = (ms: number) => {
    until = Math.max(until, Date.now() + ms);
  };
  return {
    open,
    hold,
    /** Several questions that fail together count once. */
    lost: () => {
      if (open()) hold(wait(++failed, 1_000));
    },
    won: () => {
      failed = 0;
    },
  };
}

const [ours, everybodys] = [door(), door()];
const doors = () => ({ search: door(), toptrending: door() });
/** `gap` is the shortest time between two questions, so that some are left for the quotes. */
const SOURCES = [
  { base: `${DATA}/assets`, full: true, shared: ours, own: doors(), gap: 0 },
  { base: "https://api.jup.ag/tokens/v2", full: false, shared: everybodys, own: doors(), gap: 4_000 },
  { base: "https://lite-api.jup.ag/tokens/v2", full: false, shared: everybodys, own: doors(), gap: 4_000 },
];

/** Its answers allow the browser to keep them for ten seconds, and here they are wanted fresh. */
const get = (url: string) => fetch(url, { cache: "no-store", signal: AbortSignal.timeout(10_000) });
const refused = ({ status }: Response) => status === 429 || status === 403;

/** Coins as Jupiter writes them. `full` says whether everything is in there that it knows. */
export type Answer = { coins: unknown[]; full: boolean };

/** `search` takes a name or addresses with commas between them, `toptrending` a stretch of time. Throws if nobody answers. */
export async function coins(kind: "search" | "toptrending", what: string): Promise<Answer> {
  for (const { base, full, shared, own, gap } of SOURCES) {
    if (!shared.open() || !own[kind].open()) continue;
    shared.hold(gap);
    try {
      const answer = await get(kind === "search" ? `${base}/search?query=${encodeURIComponent(what)}` : `${base}/toptrending/${what}?limit=100`);
      if (Number(answer.headers.get("x-ratelimit-remaining") ?? 9) < 2) shared.hold(10_000);
      if (refused(answer)) {
        shared.lost();
        continue;
      }
      const found: unknown = answer.ok ? await answer.json() : null;
      if (Array.isArray(found)) {
        shared.won();
        own[kind].won();
        return { coins: found, full };
      }
    } catch {
      // The next one may know.
    }
    own[kind].lost();
  }
  throw new Error("Jupiter does not answer");
}

/** What only the first address has: trades and holders. */
export async function page(path: string): Promise<unknown> {
  if (!ours.open()) throw new Error("Jupiter wants a pause");
  const answer = await get(`${DATA}/${path}`);
  if (refused(answer)) ours.lost();
  if (!answer.ok) throw new Error(`Jupiter says ${answer.status}`);
  ours.won();
  return answer.json();
}
