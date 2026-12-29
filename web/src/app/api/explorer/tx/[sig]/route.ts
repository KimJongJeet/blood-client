import { mergeTxDetail, parseRpcTx, parseSvmTx } from "@/lib/explorer-read";
import { readMarket } from "@/lib/node";
import { isTooMuch } from "@/lib/pace";
import { refuse, rpc, shared } from "@/lib/rpc";

export const dynamic = "force-dynamic";

const TX_SIG_RE = /^[1-9A-HJ-NP-Za-km-z]{80,90}$/;
const MOST_REQUESTS = 120;
const RPC_TIMEOUT_MS = 4_000;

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

/**
 * Transaction detail endpoint combining Blood SVM's zero-RPC terminal attribution, anti-masking proof,
 * and trade verdict with RPC's full balance deltas, instruction list, and program logs.
 * Always succeeds with Blood SVM data even if RPC times out or errors.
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

  const [svmText, rpcRaw] = await Promise.all([
    readMarket(`/market/explorer/tx/${sig}`, 10),
    withTimeout(
      rpc<unknown>("getTransaction", sig, {
        encoding: "jsonParsed",
        maxSupportedTransactionVersion: 0,
        commitment: "confirmed",
      }),
      RPC_TIMEOUT_MS,
    ),
  ]);

  const blood = parseSvmTx(parseJson(svmText));
  const rpcTx = parseRpcTx(sig, rpcRaw);
  const merged = mergeTxDetail(blood, rpcTx);

  if (!merged) {
    return refuse("Transaction not found.", 404);
  }

  return shared(merged, merged.source === "blood" ? 10 : 60);
}
