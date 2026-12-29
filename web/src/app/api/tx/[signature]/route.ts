import { seenByNode } from "@/lib/courier";
import type { Look } from "@/lib/journey";
import { readMarket } from "@/lib/node";
import { isTooMuch } from "@/lib/pace";
import { refuse, rpc } from "@/lib/rpc";
import { parseJsonSafe, resolveHybridTxStatus } from "@/lib/wallet-hybrid";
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
 * Where a transaction stands: "pending", "done", or "failed" and why. Checks Blood Node `/sent` and Blood SVM
 * `/market/explorer/tx/<sig>` first so executed swaps confirm at 0 RPC, falling back to upstream RPC when pending
 * or failed (so `why(...)` delivers the exact human-readable refusal reason).
 */
export async function GET(request: Request, { params }: RouteContext<"/api/tx/[signature]">) {
  if (isTooMuch(request, "tx", 180)) return refuse("Too much at once. Wait a minute.", 429);
  const { signature } = await params;
  if (!SIGNATURE.test(signature)) return refuse("This is no signature.", 400);

  const [node, svmBody] = await Promise.all([
    seenByNode(signature),
    readMarket(`/market/explorer/tx/${signature}`, 0),
  ]);

  const resolved = await resolveHybridTxStatus({
    signature,
    node,
    svmTxRaw: parseJsonSafe(svmBody),
    fetchRpcStatus: () => status(signature),
    explainError: why,
  });

  if (!resolved) return refuse("The chain does not answer right now.", 502);

  return Response.json(resolved.look, {
    headers: {
      "cache-control": "no-store",
      "X-Blood-Source": resolved.source,
      "X-Blood-Rpc-Calls": String(resolved.rpcCalls),
    },
  });
}
