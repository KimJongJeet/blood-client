import type { Launch } from "@/lib/launch";
import { readCoin } from "@/lib/node";
import { ADDRESS, refuse, shared } from "@/lib/rpc";
import type { Entry, TapePage } from "@/lib/tape";

/** The node's page of one coin: its row in the list, and the last transactions that name it. */
type Page = { at: number; coin: Launch; tape: [signature: string, slot: number, at: number, signer: string, kind: Entry["kind"]][] };

/** What our node has read about one coin, or `null` if it is none of those it follows. */
export async function GET(_: Request, { params }: RouteContext<"/api/coins/[mint]">) {
  const { mint } = await params;
  if (!ADDRESS.test(mint)) return refuse("This is no address.", 400);
  const page = await readCoin(mint);
  if (page === undefined) return refuse("The node cannot be reached right now.", 503);
  if (page === null) return shared(null, 5);
  const { at, coin, tape } = JSON.parse(page) as Page;
  const [slot, made, late, , maker, , , , named, , signers = 0] = coin;
  const body: TapePage = { at, slot, made, late, maker, named, signers, entries: tape.map(([signature, slot, at, signer, kind]) => ({ signature, slot, at, signer, kind })) };
  return shared(body, 2);
}
