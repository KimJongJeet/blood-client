import { bloodGetSignatureStatuses } from "@/lib/blood-chain";
import { seenByNode } from "@/lib/courier";
import type { Look } from "@/lib/journey";
import { readMarket } from "@/lib/node";
import { isTooMuch } from "@/lib/pace";
import { refuse } from "@/lib/rpc";
import { type ChainTxStatusResult, parseJsonSafe, resolveHybridTxStatus } from "@/lib/wallet-hybrid";
import { why } from "@/lib/why";

const SIGNATURE = /^[1-9A-HJ-NP-Za-km-z]{64,88}$/;

async function chainStatus(signature: string): Promise<ChainTxStatusResult> {
  const { value, source, rpcCalls } = await bloodGetSignatureStatuses([signature]);
  const seen = value[0];
  let look: Omit<Look, "node">;
  if (!seen) {
    look = { status: "pending" };
  } else if (seen.err) {
    look = { status: "failed", error: why({ err: seen.err }), slot: seen.slot };
  } else {
    look = {
      status: seen.confirmationStatus === "confirmed" || seen.confirmationStatus === "finalized" ? "done" : "pending",
      slot: seen.slot,
    };
  }
  return { look, source, rpcCalls };
}

/**
 * Where a transaction stands: "pending", "done", or "failed" and why. Checks Blood Node `/sent` and Blood SVM
 * `/market/explorer/tx/<sig>` first so executed swaps confirm at 0 RPC, then resolves through 3-tier Blood Chain
 * `bloodGetSignatureStatuses` (Blood SVM -> Blood Node -> Level 3 Blood State NVMe `POST /state/statuses` at 0 RPC ->
 * upstream RPC fallback only if missing across all 3 Blood tiers).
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
    fetchChainStatus: () => chainStatus(signature),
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
