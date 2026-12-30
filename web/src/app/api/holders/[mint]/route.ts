import { readAbout, readOne, readPage } from "@/lib/holders-page";
import { FIRST_VIEW, type Mark, MARKS, type Sort, SORTS, type View, WHOM, type Whom } from "@/lib/holders-read";
import { RESTART_SECONDS } from "@/lib/node";
import { isTooMuch } from "@/lib/pace";
import { ADDRESS, refuse } from "@/lib/rpc";

export const dynamic = "force-dynamic";

const MOST_REQUESTS = 180;
const AWAY = "This cannot be read right now.";
const answer = (body: unknown, seconds: number) => Response.json(body, { headers: { "cache-control": `public, max-age=0, s-maxage=${seconds}, stale-while-revalidate=${Math.max(seconds * 5, 30)}, stale-if-error=${RESTART_SECONDS}` } });

function viewOf(asked: URLSearchParams): View {
  const [who, sort, only] = [asked.get("who"), asked.get("sort"), asked.get("only")];
  const first = FIRST_VIEW[WHOM.includes(who as Whom) ? (who as Whom) : "holders"];
  return {
    who: first.who,
    sort: SORTS.includes(sort as Sort) ? (sort as Sort) : first.sort,
    up: asked.has("up"),
    only: MARKS.includes(only as Mark) ? (only as Mark) : null,
    find: (asked.get("find") ?? "").replace(/[^\p{L}\p{N} .]/gu, "").trim().slice(0, 44),
  };
}

/** Who holds a coin, traded it best, or came first: a hundred of them in the wanted order. With `one` a single wallet, and with
 *  `wallet` what else there is to say about it. */
export async function GET(request: Request, { params }: RouteContext<"/api/holders/[mint]">) {
  if (isTooMuch(request, "holders", MOST_REQUESTS)) return refuse("Too much at once. Wait a minute.", 429);
  const { mint } = await params;
  const asked = new URL(request.url).searchParams;
  const [wallet, one, from] = [asked.get("wallet"), asked.get("one"), Number(asked.get("from") ?? 0)];
  if (![mint, wallet, one].every((address) => address === null || ADDRESS.test(address)) || !Number.isInteger(from) || from < 0 || from > 1e8) return refuse("Unknown holders.", 400);
  try {
    if (wallet) return answer(await readAbout(mint, wallet), 15);
    const page = await (one ? readOne(mint, one) : readPage(mint, viewOf(asked), from));
    return page ? answer(page, 2) : refuse("Nobody knows this coin.", 404);
  } catch {
    return refuse(AWAY, 502);
  }
}
