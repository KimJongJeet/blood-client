import "server-only";
import { after } from "next/server";
import type { CoinAbout } from "./about-read";
import { resolveAboutMint } from "./about-server";
import { isAddress } from "./market-read";

// Where the makers of coins can be found. A list shows that of every coin in it, so it comes beside the rows: what is known at once, and the
// rest with the answer after that, because it is looked up when this one has left. Nobody ever waits for it.

type Links = CoinAbout["links"];
/** Without links it is known that there are none, or that nobody could tell. */
type Known = { links: Links | null; until: number; failed: number };

/** What somebody wrote beside a coin hardly ever changes. What could not be read is looked up again after a minute, and then less and less often. */
const [STANDS_MS, AGAIN_MS, LONGEST_MS] = [6 * 3_600_000, 60_000, 3_600_000];
/** So many are remembered, so many looked up at a time, and so many may wait. The ones that were asked for last come first. Most of these files
 *  and of the pictures lie at the same few places, which turn everybody away who wants too many at once: after a no the next one waits. */
const [MOST, AT_ONCE, WAITING, PAUSE_MS] = [10_000, 4, 400, 2_000];

const known = new Map<string, Known>();
const flying = new Set<string>();
let waiting: string[] = [];
let busy = 0;

/** Whether somebody could tell. */
async function look(mint: string): Promise<boolean> {
  const said = await resolveAboutMint(mint).catch(() => null);
  const had = known.get(mint);
  const failed = !said || (said.status === 200 ? said.degraded : !said.cacheable) ? (had?.failed ?? 0) + 1 : 0;
  const found = said?.status === 200 && Object.values(said.about.links).some(Boolean) ? said.about.links : null;
  const links = found ?? (failed && had ? had.links : null);
  known.delete(mint);
  known.set(mint, { links, failed, until: Date.now() + (failed ? Math.min(AGAIN_MS * 2 ** (failed - 1), LONGEST_MS) : STANDS_MS) });
  for (const old of known.keys()) {
    if (known.size <= MOST) break;
    known.delete(old);
  }
  return !failed;
}

async function work() {
  busy++;
  for (let mint = waiting.shift(); mint; mint = waiting.shift()) {
    flying.add(mint);
    const told = await look(mint);
    flying.delete(mint);
    if (!told) await new Promise((later) => setTimeout(later, PAUSE_MS));
  }
  busy--;
}

/** Looks these up, and is over when nobody waits any more. */
async function lookUp(mints: string[]) {
  const asked = new Set(mints);
  waiting = [...mints, ...waiting.filter((mint) => !asked.has(mint))].slice(0, WAITING);
  await Promise.all(Array.from({ length: Math.min(AT_ONCE - busy, waiting.length) }, work));
}

/** What is known about these coins, by the address of the coin, and only of those that have some. */
export function linksOf(mints: string[]): Record<string, Links> {
  const now = Date.now();
  const missing = mints.filter((mint) => !((known.get(mint)?.until ?? 0) > now) && !flying.has(mint) && !waiting.includes(mint));
  if (missing.length) after(() => lookUp(missing));
  return Object.fromEntries(mints.flatMap((mint) => (known.get(mint)?.links ? [[mint, known.get(mint)!.links!]] : [])));
}

/** A page with rows of coins, with `links` beside them. */
export function withLinks(text: string): string {
  if (!text.includes('"rows"')) return text;
  const page = JSON.parse(text) as { rows?: unknown };
  const links = linksOf(Array.isArray(page.rows) ? page.rows.map((row) => (Array.isArray(row) ? row[0] : null)).filter(isAddress) : []);
  return Object.keys(links).length ? JSON.stringify({ ...page, links }) : text;
}
