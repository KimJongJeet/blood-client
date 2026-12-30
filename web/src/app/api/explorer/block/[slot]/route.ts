import {
  applyLeaderFallbacks,
  type ExplorerBlockDetailData,
  parseRpcBlock,
  parseSlotLeadersRange,
  parseStateBlockDetail,
  parseSvmBlock,
} from "@/lib/explorer-read";
import { postState, readMarket, readNode, readState } from "@/lib/node";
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

async function enrichBlockLeaderFromProphet(
  detail: ExplorerBlockDetailData,
  scheduleJson: unknown,
): Promise<ExplorerBlockDetailData> {
  if (detail.block.leader) return detail;
  const slot = detail.block.slot;
  const leadersRaw = await postState(
    "/state/rpc",
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "getSlotLeaders",
      params: [slot, 1],
    }),
    1_200,
  );
  const slotLeaders = parseSlotLeadersRange(slot, parseJson(leadersRaw));
  const [block] = applyLeaderFallbacks([detail.block], {
    schedule: scheduleJson,
    slotLeaders,
  });
  return { ...detail, block };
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
 * Block detail endpoint. Blood-first across Blood SVM, Level 3 Blood State NVMe,
 * Blood Node `/live`, and local Prophet leader schedule (0 external RPC on local hits),
 * falling back to upstream Solana RPC `getBlock` only when all local Blood tiers miss.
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

  // 1. Query Blood SVM, Blood Node `/live`, Blood State NVMe, and Prophet schedule in parallel.
  const [svmText, liveText, stateText, scheduleText] = await Promise.all([
    readMarket(`/market/explorer/block/${slotNum}`, 5),
    readNode("/live", 1),
    readState(`/state/block/${slotNum}`, 10),
    readState("/v1/schedule", 5),
  ]);

  const svmJson = parseJson(svmText);
  const liveJson = parseJson(liveText);
  const stateJson = parseJson(stateText);
  const scheduleJson = parseJson(scheduleText);
  const leaderSources = { schedule: scheduleJson };

  // 2. Prefer Blood SVM when it has the slot (includes sBPF execution & swap/spoof telemetry).
  if (parseSvmBlock(slotNum, svmJson, null)) {
    const blood = await enrichBlockLeaderFromProphet(
      parseSvmBlock(slotNum, svmJson, liveJson, leaderSources)!,
      scheduleJson,
    );
    return respondWithHeaders(blood, 5, "blood-svm", 0);
  }

  // 3. Otherwise serve directly from Level 3 Blood State NVMe (enriched with `/live` + Prophet leader).
  const stateBlock = parseStateBlockDetail(slotNum, stateJson, liveJson, leaderSources);
  if (stateBlock) {
    const enriched = await enrichBlockLeaderFromProphet(stateBlock, scheduleJson);
    return respondWithHeaders(enriched, 10, "blood-state", 0);
  }

  // 4. Serve brand-new slots already present in Blood Node `/live`.
  const liveBlock = parseSvmBlock(slotNum, null, liveJson, leaderSources);
  if (liveBlock) {
    const enriched = await enrichBlockLeaderFromProphet(liveBlock, scheduleJson);
    return respondWithHeaders(enriched, 5, "blood-node", 0);
  }

  // 5. Historical slot fallback via upstream failover RPC (request rewards so fee leader is populated).
  try {
    const rpcBlock = await rpc<unknown>("getBlock", slotNum, {
      encoding: "jsonParsed",
      maxSupportedTransactionVersion: 1,
      transactionDetails: "full",
      rewards: true,
    });
    if (!rpcBlock) {
      return refuse("Block not found.", 404);
    }
    const parsed = parseRpcBlock(slotNum, rpcBlock, leaderSources);
    if (!parsed) {
      return refuse("Block not found.", 404);
    }
    const enriched = await enrichBlockLeaderFromProphet(parsed, scheduleJson);
    return respondWithHeaders(enriched, 60, "rpc-fallback", 1);
  } catch (err) {
    const message = err instanceof Error ? err.message : "";
    if (NOT_FOUND_RE.test(message)) {
      return refuse("Block was skipped or is no longer available.", 404);
    }
    return refuse("Unable to read block right now.", 502);
  }
}
