import type { LaunchPage } from "@/lib/launch";
import { readLaunches } from "@/lib/launches-server";
import { choose } from "@/lib/list";
import { refuse, shared } from "@/lib/rpc";

export const dynamic = "force-dynamic";
export const preferredRegion = ["fra1", "cdg1", "lhr1"];

/** A window that was opened before there was `/api/list` asks for so many every second. */
const JUST_NOW = 12;

/** The coins that were launched, thinned out. */
export async function GET(request: Request) {
  const few = new URL(request.url).searchParams.has("newest");
  const said = await readLaunches();
  if (!said) return refuse("The node cannot be reached right now.", 503);
  const { newest, busiest } = choose(said.coins);
  const { at, minute, late } = said;
  return shared({ at, minute, late, newest: few ? newest.slice(0, JUST_NOW) : newest, busiest: few ? [] : busiest } satisfies LaunchPage, few ? 1 : 2);
}
