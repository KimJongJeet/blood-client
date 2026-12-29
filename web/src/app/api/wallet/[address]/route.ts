import { parseSvmTokens } from "@/lib/blood-rpc";
import { readMarket } from "@/lib/node";
import { isTooMuch } from "@/lib/pace";
import { allPools } from "@/lib/pool-list";
import { ADDRESS, refuse, rpc } from "@/lib/rpc";
import type { Token } from "@/lib/token";
import { facts } from "@/lib/token-facts";
import {
  assembleHeldTokens,
  determineWalletHeaders,
  mergeWalletTokens,
  parseJsonSafe,
  resolveHybridBalance,
  type RpcParsedTokenAccount,
} from "@/lib/wallet-hybrid";

const PROGRAMS = ["TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"];

/** What a wallet holds: its SOL in lamports, and its tokens, the most valuable first. */
export async function GET(request: Request, { params }: RouteContext<"/api/wallet/[address]">) {
  if (isTooMuch(request, "wallet", 90)) return refuse("Too much at once. Wait a minute.", 429);
  const { address } = await params;
  if (!ADDRESS.test(address)) return refuse("This is no address.", 400);
  try {
    // Query Blood SVM first in parallel (also nudges Blood SVM's background clerk to hydrate this wallet into RAM).
    const [svmBalanceText, svmTokensText] = await Promise.all([
      readMarket(`/market/rpc/balance/${address}`, 1),
      readMarket(`/market/rpc/tokens/${address}`, 1),
    ]);
    const svmBalanceRaw = parseJsonSafe(svmBalanceText);
    const svmTokens = parseSvmTokens(parseJsonSafe(svmTokensText), address);

    // Warm/sure Blood SVM balance skips upstream RPC `getBalance` (0 RPC).
    // Token accounts are queried with graceful degradation so Blood SVM live holdings still return 200 OK if RPC fails.
    const [balance, pools, ...rpcPrograms] = await Promise.all([
      resolveHybridBalance(svmBalanceRaw, () =>
        rpc<{ value: number }>("getBalance", address, { commitment: "confirmed" }),
      ),
      allPools().catch(() => []),
      ...PROGRAMS.map((programId) =>
        rpc<{ value: RpcParsedTokenAccount[] }>(
          "getTokenAccountsByOwner",
          address,
          { programId },
          { encoding: "jsonParsed", commitment: "confirmed" },
        )
          .then((res) => ({ programId, accounts: Array.isArray(res?.value) ? res.value : [] }))
          .catch(() => null),
      ),
    ]);

    if (!balance) return refuse("The wallet cannot be read right now.", 502);

    const rpcTokenProgramsSucceeded = rpcPrograms.filter((entry) => entry !== null).length;
    if (rpcTokenProgramsSucceeded === 0 && svmTokens === null) {
      return refuse("The wallet cannot be read right now.", 502);
    }

    const merged = mergeWalletTokens(rpcPrograms, svmTokens);
    const shareMints = new Set(pools.map((pool) => pool.sharesMint));
    const needFacts = merged.mintsNeedingFacts.filter((mint) => !shareMints.has(mint)).slice(0, 100);
    const known = needFacts.length
      ? await facts(needFacts).catch(() => new Map<string, Token>())
      : new Map<string, Token>();
    const tokens = assembleHeldTokens(merged.holdings, pools, known);

    const { source, rpcCalls } = determineWalletHeaders({
      balanceSource: balance.source,
      balanceRpcCalls: balance.rpcCalls,
      rpcTokenProgramsSucceeded,
      svmTokensAvailable: svmTokens !== null,
      svmContributed: merged.svmContributed,
    });

    return Response.json(
      { sol: String(balance.lamports), tokens },
      {
        headers: {
          "cache-control": "no-store",
          "X-Blood-Source": source,
          "X-Blood-Rpc-Calls": String(rpcCalls),
        },
      },
    );
  } catch {
    return refuse("The wallet cannot be read right now.", 502);
  }
}
