import { bloodGetBalance, bloodGetMinRentExemption, bloodReadRunning } from "@/lib/blood-chain";
import { type BloodSource, isValidAddress, mergeBloodSources, parseSvmTokens } from "@/lib/blood-rpc";
import { readMarket, readState } from "@/lib/node";
import { isTooMuch } from "@/lib/pace";
import { inTime } from "@/lib/patience";
import { allPools } from "@/lib/pool-list";
import { refuse } from "@/lib/rpc";
import type { Token } from "@/lib/token";
import { costsOf, facts } from "@/lib/token-facts";
import { assembleHeldTokens, mergeWalletTokens, parseJsonSafe } from "@/lib/wallet-hybrid";
import { byProgram, newSlips, readSlips, settled } from "@/lib/wallet-read";

export const preferredRegion = ["fra1", "cdg1", "lhr1"];

/** So many token accounts of a wallet are listed, and so many of them the engine is asked about. */
const [MOST_LISTED, MOST_ASKED] = [1_000, 300];
/** A list that takes longer, of a wallet with tens of thousands of them, is left out. The SOL does not wait for it. */
const LIST_MS = 2_500;
/** The pools only tell whether a token is a share of one of them, and the rent only what may stay behind. */
const POOLS_MS = 1_000;

/**
 * What a wallet holds: its SOL in lamports, and its tokens, the most valuable first. All of it is right at a slot that is a
 * minute old at most, and what the engine has seen moving since is as it is right now. `complete` is false if there may be
 * more tokens than these. The chain keeps an account that holds nothing at all or at least `least`, which is null if nobody
 * can tell.
 */
export async function GET(request: Request, { params }: RouteContext<"/api/wallet/[address]">) {
  if (isTooMuch(request, "wallet", 90)) return refuse("Too much at once. Wait a minute.", 429);
  const { address } = await params;
  if (!isValidAddress(address)) return refuse("This is no address.", 400);
  try {
    const [balance, listed, heard, pools, least] = await Promise.all([
      bloodGetBalance(address).catch(() => null),
      readState(`/state/tokens/${address}?limit=${MOST_LISTED}`, 1, LIST_MS),
      // Not even a second old: a coin that was bought just now is in no other list yet.
      readMarket(`/market/rpc/tokens/${address}`, 0),
      inTime(allPools(), POOLS_MS, []),
      inTime(bloodGetMinRentExemption(0), POOLS_MS, null),
    ]);
    if (!balance || !Number.isSafeInteger(balance.value) || balance.value < 0) return refuse("The wallet cannot be read right now.", 502);

    const list = readSlips(parseJsonSafe(listed));
    const traded = parseSvmTokens(parseJsonSafe(heard), address);
    const slips = [...newSlips(address, traded, list?.slips ?? []), ...(list?.slips ?? [])];
    const running = await bloodReadRunning(slips.slice(0, MOST_ASKED).map((slip) => slip.address));
    const held = settled(address, slips, running).filter(({ amount }) => amount !== "0");

    // The engine reckons with the trades that it has seen. That names and prices a token, but it does not count what is there.
    const mints = new Set(held.map(({ mint }) => mint));
    const merged = mergeWalletTokens(byProgram(held), traded && { ...traded, tokens: traded.tokens.filter(({ mint }) => mints.has(mint)) });
    const shareMints = new Set(pools.map((pool) => pool.sharesMint));
    const needFacts = merged.mintsNeedingFacts.filter((mint) => !shareMints.has(mint)).slice(0, 100);
    // Of an old coin the engine may only know the price in a small pool. The most valuable ones come first: more than a hundred are not asked about.
    const priced = [...(traded?.tokens ?? [])].sort((a, b) => (b.valueUsd ?? 0) - (a.valueUsd ?? 0)).map(({ mint }) => mint);
    const [known, costs] = await Promise.all([
      needFacts.length ? facts(needFacts).catch(() => new Map<string, Token>()) : new Map<string, Token>(),
      costsOf([...priced, ...needFacts].filter((mint) => merged.holdings.has(mint) && !shareMints.has(mint))),
    ]);

    const sources: BloodSource[] = [balance.source];
    if (list) sources.push("blood-state");
    if (merged.svmContributed || running.some((one) => one !== undefined)) sources.push("blood-svm");
    return Response.json(
      {
        sol: String(balance.value),
        least: least === null ? null : String(least),
        tokens: assembleHeldTokens(merged.holdings, pools, known, costs),
        complete: list?.whole === true && held.every(({ decimals }) => decimals !== null),
        slot: balance.slot,
      },
      { headers: { "cache-control": "no-store", "X-Blood-Source": mergeBloodSources(sources), "X-Blood-Rpc-Calls": "0" } },
    );
  } catch {
    return refuse("The wallet cannot be read right now.", 502);
  }
}
