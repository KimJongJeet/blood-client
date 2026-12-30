import "server-only";
import { bloodGetMultipleAccounts } from "./blood-chain";
import { programLabel } from "./explorer-read";
import type { Picture } from "./forensics/judge";
import { bytesOf } from "./rpc";
import { METEORA_DLMM_PROGRAM, ORCA_WHIRLPOOL_PROGRAM, parseTokenAccount, RAYDIUM_CLMM_PROGRAM, vaultsOf } from "./safety-read";
import { SOL_MINT, USDC_MINT } from "./token";

const USDT_MINT = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";
/** The engine does not read these programs, but their pools say where their money lies. */
const UNREAD = new Set([METEORA_DLMM_PROGRAM, ORCA_WHIRLPOOL_PROGRAM, RAYDIUM_CLMM_PROGRAM].map(programLabel));
/** So many pools are looked at, the fullest first. */
const MOST = 40;
/** Pools with less than this part of all the coins that lie in pools change nothing. */
const CRUMB = 0.1;

/** The SOL and the dollars, in dollars, that lie in the pools of a coin that the engine does not read. 0 if there are none to speak of,
 *  and null if nobody can tell. */
export async function moneyElsewhere({ mint: coin, places, sol }: Picture): Promise<number | null> {
  const pools = places.filter(({ kind }) => kind === "pool");
  const others = pools.filter(({ name }) => UNREAD.has(name)).slice(0, MOST);
  const share = (some: typeof pools) => some.reduce((sum, { share }) => sum + share, 0);
  if (share(others) <= share(pools) * CRUMB) return 0;
  if (!sol) return null;
  const worth: Record<string, number> = { [SOL_MINT]: sol / 1e9, [USDC_MINT]: 1e-6, [USDT_MINT]: 1e-6 };
  try {
    const { value: found } = await bloodGetMultipleAccounts(others.map(({ address }) => address), "once");
    const vaults = found.flatMap((one) => (one ? (vaultsOf(one.owner, bytesOf(one)) ?? []) : [])).filter(({ mint }) => worth[mint] && mint !== coin);
    if (!vaults.length) return found.includes(undefined) ? null : 0;
    const { value: inside } = await bloodGetMultipleAccounts(vaults.map(({ vault }) => vault));
    if (inside.includes(undefined)) return null;
    return vaults.reduce((sum, { mint }, i) => sum + Number((inside[i] && parseTokenAccount(bytesOf(inside[i]!), inside[i]!.owner)?.amount) || 0n) * worth[mint], 0);
  } catch {
    return null;
  }
}
