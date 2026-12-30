import {
  applyLeaderFallbacks,
  type ExplorerBlockDetailData,
  parseRpcBlock,
  parseSlotLeadersRange,
  parseStateBlockDetail,
  parseSvmBlock,
  withOthers,
} from "@/lib/explorer-read";
import { count } from "@/lib/format";
import { postState, readMarket, readNode, readState } from "@/lib/node";
import { isTooMuch } from "@/lib/pace";
import { inTime } from "@/lib/patience";
import { refuse, RpcError, rpcSlowly, shared } from "@/lib/rpc";

export const dynamic = "force-dynamic";
export const preferredRegion = ["fra1", "cdg1", "lhr1"];

const SLOT_RE = /^\d{1,12}$/;
const MOST_REQUESTS = 120;
/** So long the page waits for a whole block, and for what our engine has not kept of one that it knows. */
const [WHOLE_MS, REST_MS] = [8_000, 1_500];
const WHOLE = { encoding: "jsonParsed", maxSupportedTransactionVersion: 1, transactionDetails: "full", rewards: true };
/** With these our RPC says that there is no such block. */
const NONE = [-32001, -32004, -32007, -32009];

type BlockBloodSource = "blood-svm" | "blood-state" | "blood-node";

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
 * Why there is no block, by the numbers that Solana's own RPC gives for it. A slot whose leader made none has none for good,
 * and that is something else than a block that we do not have.
 */
function without(slot: number, tip: number, why: unknown): Response {
  switch (why instanceof RpcError ? why.code : null) {
    case -32007:
    case -32009:
      return Response.json({ error: "Its leader did not make one.", skipped: true }, { status: 404, headers: { "cache-control": "no-store" } });
    case -32001: {
      const first = Number(/First available block: (\d+)/.exec((why as RpcError).message)?.[1]);
      return refuse(first > slot ? `Our blocks begin at slot #${count(first)}.` : "It is older than our blocks.", 404);
    }
    case -32004:
      return refuse(slot > tip ? "This slot has not come yet." : "It is not among our blocks.", 404);
    default:
      return refuse("This block cannot be read right now.", 502);
  }
}

/**
 * A block with all its transactions. Our own RPC has every one since our snapshot whole, and our engine knows more about what
 * was traded in the last ones.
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

  // It is several megabytes, so nobody asks for it twice.
  const asked = rpcSlowly<unknown>("getBlock", slotNum, WHOLE).then(
    (block) => ({ block, error: null as unknown }),
    (error: unknown) => ({ block: null, error }),
  );
  const [svmText, liveText, scheduleText] = await Promise.all([
    readMarket(`/market/explorer/block/${slotNum}`, 5),
    readNode("/live", 1),
    readState("/state/v1/schedule", 5),
  ]);
  const [svmJson, liveJson, schedule] = [svmText, liveText, scheduleText].map(parseJson);
  const leaderSources = { schedule };

  // 1. One that our engine still has, and what it has not kept of it behind that.
  const known = parseSvmBlock(slotNum, svmJson, null) && parseSvmBlock(slotNum, svmJson, liveJson, leaderSources);
  if (known) {
    const rest = await inTime(asked, REST_MS, null);
    const blood = await enrichBlockLeaderFromProphet(withOthers(known, parseRpcBlock(slotNum, rest?.block)), schedule);
    return respondWithHeaders(blood, 5, "blood-svm", 1);
  }

  // 2. An older one. Once everybody knows how all of it ended it never changes again.
  const { block, error } = await inTime(asked, WHOLE_MS, { block: null, error: null });
  const whole = parseRpcBlock(slotNum, block, leaderSources);
  if (whole) {
    const enriched = await enrichBlockLeaderFromProphet(whole, schedule);
    return respondWithHeaders(enriched, whole.txs.every(({ ok }) => ok !== null) ? 3_600 : 60, "blood-state", 1);
  }

  // 3. Without it, what the state has written down of it: every signature, and how it ended.
  const none = error instanceof RpcError && error.code !== null && NONE.includes(error.code);
  const stateBlock = none ? null : parseStateBlockDetail(slotNum, parseJson(await readState(`/state/block/${slotNum}`, 10)), liveJson, leaderSources);
  if (stateBlock) {
    const enriched = await enrichBlockLeaderFromProphet(stateBlock, schedule);
    return respondWithHeaders(enriched, 10, "blood-state", 1);
  }

  // 4. A new one that only our node has seen yet.
  const liveBlock = parseSvmBlock(slotNum, null, liveJson, leaderSources);
  if (liveBlock) {
    const enriched = await enrichBlockLeaderFromProphet(liveBlock, schedule);
    return respondWithHeaders(enriched, 5, "blood-node", 1);
  }
  return without(slotNum, Number((liveJson as { slot?: unknown } | null)?.slot), error);
}
