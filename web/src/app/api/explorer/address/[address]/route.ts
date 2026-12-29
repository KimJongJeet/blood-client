import { type ExplorerAddressData, parseSvmAddress, programLabel } from "@/lib/explorer-read";
import { KNOWN_FUNDERS } from "@/lib/forensics-read";
import { readMarket } from "@/lib/node";
import { isTooMuch } from "@/lib/pace";
import { ADDRESS, refuse, rpc, shared } from "@/lib/rpc";

export const dynamic = "force-dynamic";

const MOST_REQUESTS = 120;
const RPC_TIMEOUT_MS = 4_000;
const LAMPORTS_PER_SOL = 1_000_000_000;

interface RpcAccountValue {
  lamports: number;
  owner: string;
  executable: boolean;
  data?: [string, string] | string;
  space?: number;
}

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

function decodedDataLen(value: RpcAccountValue): number {
  if (typeof value.space === "number" && Number.isFinite(value.space) && value.space >= 0) {
    return Math.floor(value.space);
  }
  if (Array.isArray(value.data) && typeof value.data[0] === "string") {
    try {
      return Buffer.from(value.data[0], "base64").length;
    } catch {
      return 0;
    }
  }
  return 0;
}

function buildRpcAccount(value: RpcAccountValue): NonNullable<ExplorerAddressData["account"]> | null {
  if (typeof value.lamports !== "number" || !Number.isFinite(value.lamports) || value.lamports < 0) return null;
  if (typeof value.owner !== "string" || !ADDRESS.test(value.owner)) return null;
  return {
    lamports: Math.floor(value.lamports),
    owner: value.owner,
    ownerName: programLabel(value.owner),
    executable: value.executable === true,
    dataLen: decodedDataLen(value),
  };
}

/**
 * Address inspection endpoint (wallet, mint, pool, or program).
 * Reads Blood SVM first for zero-RPC funding graphs, positions, trade history, terminal anti-masking,
 * and cached account state; only calls failover RPC `getAccountInfo` when Blood SVM's account store
 * lacks a fresh non-stale entry for this address.
 */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ address: string }> },
) {
  if (isTooMuch(request, "explorer-address", MOST_REQUESTS)) {
    return refuse("Too much at once. Wait a minute.", 429);
  }

  const { address } = await params;
  if (!ADDRESS.test(address)) {
    return refuse("Invalid Solana address.", 400);
  }

  // 1. Always ask Blood SVM first.
  const svmText = await readMarket(`/market/explorer/address/${address}`, 5);
  const svmJson = parseJson(svmText);
  const blood = parseSvmAddress(address, svmJson);
  const svmAccountStale =
    typeof svmJson === "object" &&
    svmJson !== null &&
    !Array.isArray(svmJson) &&
    typeof (svmJson as { account?: { stale?: unknown } }).account === "object" &&
    (svmJson as { account?: { stale?: unknown } }).account !== null &&
    (svmJson as { account?: { stale?: unknown } }).account?.stale === true;

  // If Blood SVM already holds a fresh non-stale account in store, serve with 0 RPC calls.
  if (blood && blood.account !== null && !svmAccountStale) {
    return shared(blood, 5);
  }

  // 2. Opportunistically enrich live SOL balance & owner via failover RPC without ever failing Blood SVM's answer.
  const rpcResult = await withTimeout(
    rpc<{ value: RpcAccountValue | null }>("getAccountInfo", address, {
      encoding: "base64",
      commitment: "confirmed",
    }),
    RPC_TIMEOUT_MS,
  );

  if (blood) {
    if (rpcResult && rpcResult.value) {
      const account = buildRpcAccount(rpcResult.value);
      if (account) {
        const enriched: ExplorerAddressData = {
          ...blood,
          source: "blood+rpc",
          account,
          solBalance: Math.round((account.lamports / LAMPORTS_PER_SOL) * 1e9) / 1e9,
          kind: account.executable ? "program" : blood.kind,
        };
        return shared(enriched, 5);
      }
    } else if (rpcResult && rpcResult.value === null && blood.solBalance === null) {
      return shared({ ...blood, source: "blood+rpc", solBalance: 0 }, 5);
    }
    return shared(blood, 5);
  }

  // 3. Blood SVM temporarily unreachable; degrade cleanly to RPC if it answered.
  if (!rpcResult) {
    return refuse("Address data is unavailable right now.", 502);
  }

  const account = rpcResult.value ? buildRpcAccount(rpcResult.value) : null;
  const knownFunder = KNOWN_FUNDERS.get(address);
  const knownProgram = programLabel(address);
  const kind: ExplorerAddressData["kind"] = account?.executable || knownProgram ? "program" : "wallet";

  const fallback: ExplorerAddressData = {
    address,
    kind,
    source: "rpc",
    label: knownFunder?.label ?? knownProgram ?? null,
    labelKind: knownFunder?.kind ?? null,
    solPrice: null,
    solBalance: account ? Math.round((account.lamports / LAMPORTS_PER_SOL) * 1e9) / 1e9 : 0,
    account,
    fundingChain: [],
    fundedChildren: [],
    mintInfo: null,
    maker: null,
    stats: {
      coinsTraded: 0,
      holdingsCount: 0,
      buys: 0,
      sells: 0,
      boughtUsd: 0,
      soldUsd: 0,
      holdingsUsd: 0,
      pnlUsd: 0,
      earlyCount: 0,
      hiddenSplitCount: 0,
    },
    terminals: [],
    maskEvents: [],
    positions: [],
    trades: [],
    rpcTokens: [],
  };

  return shared(fallback, 5);
}
