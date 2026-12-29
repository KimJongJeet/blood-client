import { bloodGetBalance, bloodGetTokenAccountsByOwner } from "@/lib/blood-chain";
import {
  type BloodSource,
  mergeBloodSources,
  parseSvmTokens,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
} from "@/lib/blood-rpc";
import { readMarket } from "@/lib/node";
import { isTooMuch } from "@/lib/pace";
import { allPools } from "@/lib/pool-list";
import { ADDRESS, refuse } from "@/lib/rpc";
import type { Token } from "@/lib/token";
import { facts } from "@/lib/token-facts";
import {
  assembleHeldTokens,
  mergeWalletTokens,
  parseJsonSafe,
  type RpcParsedTokenAccount,
  type RpcProgramTokenAccounts,
} from "@/lib/wallet-hybrid";

export const preferredRegion = ["fra1", "cdg1", "lhr1"];

const PROGRAMS = [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID] as const;

/** What a wallet holds: its SOL in lamports, and its tokens, the most valuable first. */
export async function GET(request: Request, { params }: RouteContext<"/api/wallet/[address]">) {
  if (isTooMuch(request, "wallet", 90)) return refuse("Too much at once. Wait a minute.", 429);
  const { address } = await params;
  if (!ADDRESS.test(address)) return refuse("This is no address.", 400);
  try {
    // Query 3-tier Blood Chain (Blood SVM -> Level 3 Blood State NVMe -> RPC fallback) in parallel with
    // Blood SVM live tracked holdings so brand-new memecoin swaps overlay cleanly and degrade gracefully.
    const [balance, svmTokensText, pools, ...tokenResults] = await Promise.all([
      bloodGetBalance(address).catch(() => null),
      readMarket(`/market/rpc/tokens/${address}`, 1),
      allPools().catch(() => []),
      ...PROGRAMS.map((programId) =>
        bloodGetTokenAccountsByOwner(address, { programId }, { encoding: "jsonParsed" })
          .then((res) => ({
            programId,
            accounts: Array.isArray(res.value) ? (res.value as RpcParsedTokenAccount[]) : [],
            source: res.source,
            rpcCalls: res.rpcCalls,
          }))
          .catch(() => null),
      ),
    ]);

    if (!balance || typeof balance.value !== "number" || !Number.isSafeInteger(balance.value) || balance.value < 0) {
      return refuse("The wallet cannot be read right now.", 502);
    }

    const svmTokens = parseSvmTokens(parseJsonSafe(svmTokensText), address);
    const tokenProgramsSucceeded = tokenResults.filter((entry) => entry !== null).length;
    if (tokenProgramsSucceeded === 0 && svmTokens === null) {
      return refuse("The wallet cannot be read right now.", 502);
    }

    const rpcPrograms: (RpcProgramTokenAccounts | null)[] = tokenResults.map((entry) =>
      entry ? { programId: entry.programId, accounts: entry.accounts } : null,
    );
    const merged = mergeWalletTokens(rpcPrograms, svmTokens);
    const shareMints = new Set(pools.map((pool) => pool.sharesMint));
    const needFacts = merged.mintsNeedingFacts.filter((mint) => !shareMints.has(mint)).slice(0, 100);
    const known = needFacts.length
      ? await facts(needFacts).catch(() => new Map<string, Token>())
      : new Map<string, Token>();
    const tokens = assembleHeldTokens(merged.holdings, pools, known);

    const sources: BloodSource[] = [balance.source];
    let rpcCalls = balance.rpcCalls;
    for (const entry of tokenResults) {
      if (!entry) continue;
      sources.push(entry.source);
      rpcCalls += entry.rpcCalls;
    }
    if (merged.svmContributed || (tokenProgramsSucceeded === 0 && svmTokens !== null)) {
      sources.push("blood-svm");
    }

    return Response.json(
      { sol: String(balance.value), tokens },
      {
        headers: {
          "cache-control": "no-store",
          "X-Blood-Source": mergeBloodSources(sources),
          "X-Blood-Rpc-Calls": String(rpcCalls),
        },
      },
    );
  } catch {
    return refuse("The wallet cannot be read right now.", 502);
  }
}
