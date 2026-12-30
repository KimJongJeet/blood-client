import {
  type ExplorerTxDetailData,
  mergeTxDetail,
  parseRpcTx,
  parseStateTxDetail,
  parseSvmTx,
} from "@/lib/explorer-read";
import { readMarket, readState } from "@/lib/node";
import { isTooMuch } from "@/lib/pace";
import { refuse, rpc, shared } from "@/lib/rpc";

export const dynamic = "force-dynamic";
export const preferredRegion = ["fra1", "cdg1", "lhr1"];

const TX_SIG_RE = /^[1-9A-HJ-NP-Za-km-z]{80,90}$/;
const MOST_REQUESTS = 120;
const RPC_TIMEOUT_MS = 4_000;

type TxBloodSource = "blood-svm" | "blood-state" | "mixed" | "rpc-fallback";

function parseJson(raw: string | null | undefined): unknown {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), ms);
      }),
    ]);
  } catch {
    return null;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function respondWithHeaders(
  body: ExplorerTxDetailData,
  seconds: number,
  bloodSource: TxBloodSource,
  rpcCalls: number,
): Response {
  const response = shared(body, seconds);
  response.headers.set("X-Blood-Source", bloodSource);
  response.headers.set("X-Blood-Rpc-Calls", String(rpcCalls));
  return response;
}

/**
 * Transaction detail endpoint powered by a Blood-first Blood SVM + Level 3 Blood State NVMe waterfall.
 * Returns immediately at 0 external RPC whenever either local Blood tier finds the signature (unless `?full=1`
 * explicitly requests upstream RPC balance deltas and program logs), falling back to upstream
 * `getTransaction` when both local tiers miss or `?full=1` is passed.
 */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ sig: string }> },
) {
  if (isTooMuch(request, "explorer-tx", MOST_REQUESTS)) {
    return refuse("Too much at once. Wait a minute.", 429);
  }

  const { sig } = await params;
  if (!TX_SIG_RE.test(sig)) {
    return refuse("Invalid transaction signature.", 400);
  }

  let wantFull = false;
  try {
    wantFull = new URL(request.url).searchParams.get("full") === "1";
  } catch {
    wantFull = false;
  }

  // 1. Query Blood SVM and Level 3 Blood State NVMe in parallel (0 RPC).
  const [svmText, stateText] = await Promise.all([
    readMarket(`/market/explorer/tx/${sig}`, 10),
    readState(`/state/tx/${sig}`, 10),
  ]);

  const blood = parseSvmTx(parseJson(svmText));
  const stateTx = parseStateTxDetail(sig, parseJson(stateText));
  const bloodMerged = mergeTxDetail(blood, stateTx);

  // 2. Serve immediately at 0 RPC when either Blood tier hit and full RPC trace was not requested.
  if (bloodMerged && !wantFull) {
    const headerSource: TxBloodSource =
      blood && stateTx ? "mixed" : blood ? "blood-svm" : "blood-state";
    return respondWithHeaders(bloodMerged, 10, headerSource, 0);
  }

  // 3. Fall back to upstream RPC only on a double miss or explicit `?full=1` request.
  const rpcRaw = await withTimeout(
    rpc<unknown>("getTransaction", sig, {
      encoding: "jsonParsed",
      maxSupportedTransactionVersion: 1,
      commitment: "confirmed",
    }),
    RPC_TIMEOUT_MS,
  );

  const rpcTx = parseRpcTx(sig, rpcRaw);
  const merged = mergeTxDetail(bloodMerged, rpcTx);

  if (!merged) {
    return refuse("Transaction not found.", 404);
  }

  const headerSource: TxBloodSource =
    bloodMerged && rpcTx
      ? "mixed"
      : rpcTx
        ? "rpc-fallback"
        : blood && stateTx
          ? "mixed"
          : blood
            ? "blood-svm"
            : "blood-state";

  return respondWithHeaders(merged, merged.source === "blood" ? 10 : 60, headerSource, 1);
}
