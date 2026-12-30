import {
  type ExplorerAddressData,
  parseStateAddressAccount,
  parseStateAddressSignatures,
  parseStateAddressTokens,
  parseSvmAddress,
  programLabel,
} from "@/lib/explorer-read";
import { KNOWN_FUNDERS } from "@/lib/forensics-read";
import { readMarket, readState } from "@/lib/node";
import { isTooMuch } from "@/lib/pace";
import { ADDRESS, refuse, rpc, shared } from "@/lib/rpc";

export const dynamic = "force-dynamic";
export const preferredRegion = ["fra1", "cdg1", "lhr1"];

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

function respondWithHeaders(
  body: ExplorerAddressData,
  seconds: number,
  bloodSource: "blood-svm" | "blood-state" | "mixed" | "rpc-fallback",
  rpcCalls: number,
): Response {
  const response = shared(body, seconds);
  response.headers.set("X-Blood-Source", bloodSource);
  response.headers.set("X-Blood-Rpc-Calls", String(rpcCalls));
  return response;
}

/**
 * Blood-first Wallet X-Ray address inspection endpoint (wallet, mint, pool, or program).
 * Queries Blood SVM (funding graphs, positions, trade history, terminal anti-masking) and
 * Blood State NVMe (snapshot-indexed accounts, SPL & Token-2022 holdings, recent signatures) in parallel.
 * Uses Blood SVM account if fresh (`!stale`), else Blood State NVMe account if `known && sure && !stale`,
 * and falls back to upstream RPC `getAccountInfo` when BOTH tiers lack a fresh authoritative entry.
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

  // 1. Query Blood SVM + Blood State NVMe tiers in parallel (resilient if any tier returns null).
  const [svmText, stateAccountText, stateTokensText, stateSigsText] = await Promise.all([
    readMarket(`/market/explorer/address/${address}`, 5),
    readState(`/state/account/${address}`, 2),
    readState(`/state/tokens/${address}?limit=200`, 5),
    readState(`/state/signatures/${address}?limit=50`, 5),
  ]);

  const svmJson = parseJson(svmText);
  const blood = parseSvmAddress(address, svmJson);
  const svmAccountStale =
    typeof svmJson === "object" &&
    svmJson !== null &&
    !Array.isArray(svmJson) &&
    typeof (svmJson as { account?: { stale?: unknown } }).account === "object" &&
    (svmJson as { account?: { stale?: unknown } }).account !== null &&
    (svmJson as { account?: { stale?: unknown } }).account?.stale === true;

  const stateAccount = parseStateAddressAccount(parseJson(stateAccountText));
  const stateTokens = parseStateAddressTokens(
    parseJson(stateTokensText),
    blood?.positions ?? [],
    blood?.solPrice ?? null,
  );
  const stateSigs = parseStateAddressSignatures(parseJson(stateSigsText));

  const svmHasFreshAccount = blood !== null && blood.account !== null && !svmAccountStale;
  const stateHasFreshAccount =
    stateAccount !== null && stateAccount.known && stateAccount.sure && !stateAccount.stale;

  const svmHasIntel =
    blood !== null &&
    (svmHasFreshAccount ||
      blood.fundingChain.length > 0 ||
      blood.fundedChildren.length > 0 ||
      blood.mintInfo !== null ||
      blood.maker !== null ||
      blood.positions.length > 0 ||
      blood.trades.length > 0 ||
      blood.terminals.length > 0 ||
      blood.maskEvents.length > 0);

  const hasStateData = stateHasFreshAccount || stateTokens !== null || stateSigs !== null;

  // 2. 0-RPC account waterfall: only touch upstream RPC when BOTH Blood SVM and Blood State NVMe
  //    lack a fresh sure entry for this address.
  let rpcCalls = 0;
  let rpcResult: { value: RpcAccountValue | null } | null = null;
  if (!svmHasFreshAccount && !stateHasFreshAccount) {
    rpcCalls = 1;
    rpcResult = await withTimeout(
      rpc<{ value: RpcAccountValue | null }>("getAccountInfo", address, {
        encoding: "base64",
        commitment: "confirmed",
      }),
      RPC_TIMEOUT_MS,
    );
  }

  // If every tier failed to return usable address data, surface a clean 502.
  if (!blood && !hasStateData && !rpcResult) {
    return refuse("Address data is unavailable right now.", 502);
  }

  let finalAccount: ExplorerAddressData["account"] = blood?.account ?? null;
  let finalSolBalance: number | null = blood?.solBalance ?? null;
  let rpcContributed = false;

  if (svmHasFreshAccount) {
    finalAccount = blood.account;
    finalSolBalance = blood.solBalance;
  } else if (stateHasFreshAccount) {
    finalAccount = stateAccount.account;
    finalSolBalance = stateAccount.solBalance;
  } else if (rpcResult) {
    if (rpcResult.value) {
      const rpcAccount = buildRpcAccount(rpcResult.value);
      if (rpcAccount) {
        finalAccount = rpcAccount;
        finalSolBalance = Math.round((rpcAccount.lamports / LAMPORTS_PER_SOL) * 1e9) / 1e9;
        rpcContributed = true;
      }
    } else if (rpcResult.value === null) {
      if (!blood || blood.solBalance === null || svmAccountStale) {
        finalAccount = null;
        finalSolBalance = 0;
      }
      rpcContributed = true;
    }
  }

  let source: ExplorerAddressData["source"];
  let dataSource: ExplorerAddressData["dataSource"];
  let headerSource: "blood-svm" | "blood-state" | "mixed" | "rpc-fallback";

  if (rpcContributed) {
    if (blood || hasStateData) {
      source = "blood+rpc";
      dataSource = "mixed";
      headerSource = "mixed";
    } else {
      source = "rpc";
      dataSource = undefined;
      headerSource = "rpc-fallback";
    }
  } else if (svmHasIntel && hasStateData) {
    source = "blood";
    dataSource = "mixed";
    headerSource = "mixed";
  } else if (hasStateData) {
    source = "blood";
    dataSource = "blood-state";
    headerSource = "blood-state";
  } else {
    source = "blood";
    dataSource = "blood-svm";
    headerSource = "blood-svm";
  }

  const knownFunder = KNOWN_FUNDERS.get(address);
  const knownProgram = programLabel(address);

  const base: ExplorerAddressData = blood
    ? {
        ...blood,
        kind: finalAccount?.executable ? "program" : blood.kind,
        source,
        solBalance: finalSolBalance,
        account: finalAccount,
      }
    : {
        address,
        kind: finalAccount?.executable || knownProgram ? "program" : "wallet",
        source,
        label: knownFunder?.label ?? knownProgram ?? null,
        labelKind: knownFunder?.kind ?? null,
        solPrice: null,
        solBalance: finalSolBalance,
        account: finalAccount,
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

  const payload: ExplorerAddressData = {
    ...base,
    ...(stateTokens !== null
      ? {
          nvmeTokens: stateTokens.tokens,
          nvmeTokensComplete: stateTokens.complete,
        }
      : {}),
    ...(stateSigs !== null ? { nvmeSignatures: stateSigs.signatures } : {}),
    ...(dataSource !== undefined ? { dataSource } : {}),
    rpcCalls,
  };

  return respondWithHeaders(payload, 5, headerSource, rpcCalls);
}
