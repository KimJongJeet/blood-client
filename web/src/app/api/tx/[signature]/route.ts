import { VersionedTransaction } from "@solana/web3.js";
import { seenByNode } from "@/lib/courier";
import type { Look } from "@/lib/journey";
import { readMarket, readState } from "@/lib/node";
import { ran, recorded, slotIn } from "@/lib/outcome";
import { isTooMuch } from "@/lib/pace";
import { refuse } from "@/lib/rpc";
import { parseJsonSafe } from "@/lib/wallet-hybrid";
import { why } from "@/lib/why";

export const dynamic = "force-dynamic";

const SIGNATURE = /^[1-9A-HJ-NP-Za-km-z]{64,88}$/;

/** The programs that a transaction calls, in its order, from the state's page about it. */
function calledIn(page: unknown): string[] {
  const { rawBase64 } = (page ?? {}) as { rawBase64?: unknown };
  if (typeof rawBase64 !== "string") return [];
  try {
    const { message } = VersionedTransaction.deserialize(Buffer.from(rawBase64, "base64"));
    return message.compiledInstructions.map(({ programIdIndex }) => message.staticAccountKeys[programIdIndex]?.toBase58() ?? "");
  } catch {
    return [];
  }
}

/**
 * How far a transaction is. "done" and "failed" are the word of the state or of the engine, "unknown" means that it is in a
 * block and neither of them can say yet how it ended, and "pending" that it has not been seen in any.
 */
export async function GET(request: Request, { params }: RouteContext<"/api/tx/[signature]">) {
  if (isTooMuch(request, "tx", 180)) return refuse("Too much at once. Wait a minute.", 429);
  const { signature } = await params;
  if (!SIGNATURE.test(signature)) return refuse("This is no signature.", 400);

  const [node, engine, state] = await Promise.all([
    seenByNode(signature),
    readMarket(`/market/explorer/tx/${signature}`, 0).then(parseJsonSafe),
    readState(`/state/tx/${signature}`, 0).then(parseJsonSafe),
  ]);
  // The state has it out of the validators' own snapshots within about a minute, and the engine as soon as it ran the block.
  const end = recorded(state) ?? ran(engine);
  const slot = end?.slot ?? slotIn(state) ?? slotIn((engine as { tx?: unknown } | null)?.tx) ?? node?.slot;
  const look: Look = end
    ? { status: end.err === null ? "done" : "failed", ...(end.err !== null && { error: why({ err: end.err }, calledIn(state)) }), slot, node }
    : { status: slot === undefined ? "pending" : "unknown", slot, node };
  return Response.json(look, { headers: { "cache-control": "no-store", "X-Blood-Source": end?.by ?? "blood-node" } });
}
