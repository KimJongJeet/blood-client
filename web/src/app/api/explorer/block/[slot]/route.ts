import { parseRpcBlock, parseSvmBlock } from "@/lib/explorer-read";
import { readMarket, readNode } from "@/lib/node";
import { isTooMuch } from "@/lib/pace";
import { refuse, rpc, shared } from "@/lib/rpc";

export const dynamic = "force-dynamic";

const SLOT_RE = /^\d{1,12}$/;
const MOST_REQUESTS = 120;
const NOT_FOUND_RE = /skipped|not available|not found|missing|pruned|cleaned up|slot .* was skipped/i;

function parseJson(raw: string | null | undefined): unknown {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/**
 * Block detail endpoint. Answers recent slots directly from Blood node / Blood SVM with zero RPC calls,
 * falling back to Solana RPC `getBlock` only for older historical slots outside the live ring.
 */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ slot: string }> },
) {
  if (isTooMuch(request, "explorer-block", MOST_REQUESTS)) {
    return refuse("Too much at once. Wait a minute.", 429);
  }

  const { slot } = await params;
  if (!SLOT_RE.test(slot)) {
    return refuse("Invalid slot number.", 400);
  }
  const slotNum = Number(slot);
  if (!Number.isSafeInteger(slotNum) || slotNum <= 0) {
    return refuse("Invalid slot number.", 400);
  }

  // 1. Check Blood SVM and Blood node `/live` first (0 RPC calls when present).
  const [svmText, liveText] = await Promise.all([
    readMarket(`/market/explorer/block/${slotNum}`, 5),
    readNode("/live", 1),
  ]);

  const blood = parseSvmBlock(slotNum, parseJson(svmText), parseJson(liveText));
  if (blood) {
    return shared(blood, 5);
  }

  // 2. Historical slot fallback via failover RPC.
  try {
    const rpcBlock = await rpc<unknown>("getBlock", slotNum, {
      encoding: "jsonParsed",
      maxSupportedTransactionVersion: 0,
      transactionDetails: "full",
      rewards: false,
    });
    if (!rpcBlock) {
      return refuse("Block not found.", 404);
    }
    const parsed = parseRpcBlock(slotNum, rpcBlock);
    if (!parsed) {
      return refuse("Block not found.", 404);
    }
    return shared(parsed, 60);
  } catch (err) {
    const message = err instanceof Error ? err.message : "";
    if (NOT_FOUND_RE.test(message)) {
      return refuse("Block was skipped or is no longer available.", 404);
    }
    return refuse("Unable to read block right now.", 502);
  }
}
