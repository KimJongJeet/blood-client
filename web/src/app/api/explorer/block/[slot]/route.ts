import {
  type ExplorerBlockDetailData,
  parseRpcBlock,
  parseStateBlockDetail,
  parseSvmBlock,
} from "@/lib/explorer-read";
import { readMarket, readNode, readState } from "@/lib/node";
import { isTooMuch } from "@/lib/pace";
import { refuse, rpc, shared } from "@/lib/rpc";

export const dynamic = "force-dynamic";
export const preferredRegion = ["fra1", "cdg1", "lhr1"];

const SLOT_RE = /^\d{1,12}$/;
const MOST_REQUESTS = 120;
const NOT_FOUND_RE = /skipped|not available|not found|missing|pruned|cleaned up|slot .* was skipped/i;

type BlockBloodSource = "blood-svm" | "blood-state" | "blood-node" | "rpc-fallback";

function parseJson(raw: string | null | undefined): unknown {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function respondWithHeaders(
  body: ExplorerBlockDetailData,
  seconds: number,
  bloodSource: BlockBloodSource,
  rpcCalls: number,
): Response {
  const response = shared(body, seconds);
  response.headers.set("X-Blood-Source", bloodSource);
  response.headers.set("X-Blood-Rpc-Calls", String(rpcCalls));
  return response;
}

/**
 * Block detail endpoint. Answers blocks at 0 RPC from Blood SVM, Level 3 Blood State NVMe,
 * and Blood Node `/live`, falling back to upstream Solana RPC `getBlock` only when all local
 * Blood tiers miss.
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

  // 1. Query Blood SVM, Blood Node `/live`, and Level 3 Blood State NVMe in parallel (0 RPC).
  const [svmText, liveText, stateText] = await Promise.all([
    readMarket(`/market/explorer/block/${slotNum}`, 5),
    readNode("/live", 1),
    readState(`/state/block/${slotNum}`, 10),
  ]);

  const svmJson = parseJson(svmText);
  const liveJson = parseJson(liveText);
  const stateJson = parseJson(stateText);

  // 2. Prefer Blood SVM when it has the slot (includes sBPF execution & swap/spoof telemetry).
  if (parseSvmBlock(slotNum, svmJson, null)) {
    const blood = parseSvmBlock(slotNum, svmJson, liveJson)!;
    return respondWithHeaders(blood, 5, "blood-svm", 0);
  }

  // 3. Otherwise serve directly from Level 3 Blood State NVMe (enriched with `/live` leader metadata).
  const stateBlock = parseStateBlockDetail(slotNum, stateJson, liveJson);
  if (stateBlock) {
    return respondWithHeaders(stateBlock, 10, "blood-state", 0);
  }

  // 4. Preserve 0-RPC for brand-new slots already present in Blood Node `/live`.
  const liveBlock = parseSvmBlock(slotNum, null, liveJson);
  if (liveBlock) {
    return respondWithHeaders(liveBlock, 5, "blood-node", 0);
  }

  // 5. Historical slot fallback via upstream failover RPC.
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
    return respondWithHeaders(parsed, 60, "rpc-fallback", 1);
  } catch (err) {
    const message = err instanceof Error ? err.message : "";
    if (NOT_FOUND_RE.test(message)) {
      return refuse("Block was skipped or is no longer available.", 404);
    }
    return refuse("Unable to read block right now.", 502);
  }
}
