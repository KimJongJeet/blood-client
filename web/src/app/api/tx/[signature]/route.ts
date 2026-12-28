import { seenByNode } from "@/lib/courier";
import type { Look } from "@/lib/journey";
import { isTooMuch } from "@/lib/pace";
import { fresh, refuse, rpc } from "@/lib/rpc";
import { why } from "@/lib/why";

const SIGNATURE = /^[1-9A-HJ-NP-Za-km-z]{64,88}$/;

async function status(signature: string): Promise<Omit<Look, "node">> {
  const { value } = await rpc<{ value: ({ err: unknown; confirmationStatus: string; slot: number } | null)[] }>("getSignatureStatuses", [signature]);
  const seen = value[0];
  if (!seen) return { status: "pending" };
  if (seen.err) return { status: "failed", error: why({ err: seen.err }), slot: seen.slot };
  return { status: seen.confirmationStatus === "confirmed" || seen.confirmationStatus === "finalized" ? "done" : "pending", slot: seen.slot };
}

/**
 * Where a transaction stands: "pending", "done", or "failed" and why. That is the RPC server's word. `node` is what our
 * node saw of it: how many leaders have it, and the block it read it in.
 */
export async function GET(request: Request, { params }: RouteContext<"/api/tx/[signature]">) {
  if (isTooMuch(request, "tx", 180)) return refuse("Too much at once. Wait a minute.", 429);
  const { signature } = await params;
  if (!SIGNATURE.test(signature)) return refuse("This is no signature.", 400);
  const [said, node] = await Promise.all([status(signature).catch(() => null), seenByNode(signature)]);
  if (!said && !node) return refuse("The chain does not answer right now.", 502);
  return fresh({ status: "pending", ...said, node } satisfies Look);
}
