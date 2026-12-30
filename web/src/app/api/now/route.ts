import { GET as candles } from "@/app/api/candles/[mint]/route";
import { GET as coin } from "@/app/api/coin/route";
import { GET as fees } from "@/app/api/fees/route";
import { GET as live } from "@/app/api/live/route";
import { GET as market } from "@/app/api/market/[...path]/route";
import { GET as pools } from "@/app/api/pools/route";
import { GET as tokens } from "@/app/api/tokens/route";
import { refuse } from "@/lib/rpc";

// Several questions to this site in one, each at its own address: `?q=coin&q=market/of/<mint>`. The answers come in the same order, each
// with its status. See `lib/wire.ts`.

export const dynamic = "force-dynamic";
export const preferredRegion = ["fra1", "cdg1", "lhr1"];

const MOST = 12;
/** What changes slowly holds up nobody for longer than this. If it is not there by then, it comes with the next question. */
const CALM_MS = 250;
/** Somebody who has not said anything for so long is asked again. */
const LOST_MS = 10_000;

type Said = [status: number, text: string];
const LATER: Said = [202, "null"];

/** What may be a few seconds old. The other doors have a memory of their own behind them. */
const CALM: Record<string, (request: Request) => Promise<Response>> = { coin, fees, pools, tokens };
/** The answers to those, for as long as the CDN would keep them. */
const kept = new Map<string, { until: number; said: Promise<Said> }>();

const read = async (answer: Response): Promise<Said> => [answer.status, answer.status === 200 ? await answer.text() : "null"];

/** What one of our doors says to this. */
async function knock(request: Request, path: string): Promise<Said> {
  const url = new URL(`/api/${path}`, request.url);
  const [door, ...rest] = url.pathname.split("/").slice(2);
  const same = new Request(url, { headers: request.headers });
  if (door === "live" && !rest.length) return read(await live());
  if (door === "market" && rest.length) return read(await market(same, { params: Promise.resolve({ path: rest.map(decodeURIComponent) }) }));
  if (door === "candles" && rest.length === 1) return read(await candles(same, { params: Promise.resolve({ mint: rest[0] }) }));
  return [400, "null"];
}

function calmly(request: Request, door: string): Promise<Said> {
  const had = kept.get(door);
  if (had && had.until > Date.now()) return had.said;
  const one = { until: Date.now() + LOST_MS, said: Promise.resolve(LATER) };
  one.said = (async (): Promise<Said> => {
    let seconds = 0;
    try {
      const answer = await CALM[door](new Request(new URL(`/api/${door}`, request.url), { headers: request.headers }));
      seconds = answer.ok ? Number(/s-maxage=(\d+)/.exec(answer.headers.get("cache-control") ?? "")?.[1] ?? 0) : 0;
      return await read(answer);
    } catch {
      return [500, "null"];
    } finally {
      one.until = Date.now() + seconds * 1000;
    }
  })();
  kept.set(door, one);
  return one.said;
}

export async function GET(request: Request) {
  const paths = new URL(request.url).searchParams.getAll("q");
  if (!paths.length || paths.length > MOST) return refuse(`Ask for one to ${MOST} things.`, 400);
  const isCalm = (path: string) => Object.hasOwn(CALM, path);
  const urgent = new Map(paths.filter((path) => !isCalm(path)).map((path) => [path, knock(request, path).catch((): Said => [500, "null"])]));
  const over = new Promise((resolve) => setTimeout(resolve, CALM_MS)).then(() => Promise.all(urgent.values())).then(() => LATER);
  const said = await Promise.all(
    paths.map((path) => urgent.get(path) ?? (urgent.size ? Promise.race([calmly(request, path), over]) : calmly(request, path))),
  );
  return new Response(`[${said.map(([status, text]) => `[${status},${text}]`).join(",")}]`, {
    headers: {
      "content-type": "application/json",
      // No old answer stands in for a new one here: whoever asks has an old one already.
      "cache-control": said.every(([status]) => status === 200 || status === 404) ? "public, max-age=0, s-maxage=1" : "no-store",
    },
  });
}
