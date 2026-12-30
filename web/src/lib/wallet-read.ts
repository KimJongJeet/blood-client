import { deriveAssociatedTokenAddress, isPlainObject, isValidAddress, type SvmAccountRecord, type SvmTokensResponse, TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from "./blood-rpc.ts";
import { parseTokenAccount } from "./safety-read.ts";
import type { RpcProgramTokenAccounts } from "./wallet-hybrid.ts";

// The tokens of a wallet, out of two books. The state server lists every token account of a wallet as it was up to a minute
// ago. The engine has fewer, but as they are right now, so what a swap has just moved is read there.

const PROGRAMS = [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID];

/** A token account of a wallet. */
export interface Slip {
  address: string;
  mint: string;
  program: string;
  /** In the token's smallest units. */
  amount: string;
  /** Null if nobody can read the token itself. */
  decimals: number | null;
}

/** The state server's page about the tokens of a wallet, or null if it is none. `whole`: it has every one of them. */
export function readSlips(page: unknown): { slot: number; whole: boolean; slips: Slip[] } | null {
  if (!isPlainObject(page) || !Array.isArray(page.tokens)) return null;
  const slips = page.tokens.flatMap((row): Slip[] => {
    if (!isPlainObject(row)) return [];
    const { pubkey, mint, program, amount, decimals } = row;
    if (!isValidAddress(pubkey) || !isValidAddress(mint) || typeof program !== "string" || !PROGRAMS.includes(program)) return [];
    if (typeof amount !== "string" || !/^\d+$/.test(amount)) return [];
    const known = typeof decimals === "number" && Number.isInteger(decimals) && decimals >= 0 && decimals <= 255;
    return [{ address: pubkey, mint, program, amount, decimals: known ? decimals : null }];
  });
  const slot = typeof page.slot === "number" && Number.isSafeInteger(page.slot) && page.slot > 0 ? page.slot : 0;
  return { slot, whole: page.complete === true && slips.length === page.tokens.length, slips };
}

/** Where the engine says that the wallet has traded a token, and the list of the state server does not know of it yet. */
export function newSlips(owner: string, traded: SvmTokensResponse | null, slips: readonly Slip[]): Slip[] {
  const listed = new Set(slips.map(({ mint }) => mint));
  return (traded?.tokens ?? []).flatMap(({ mint, tokenProgram, decimals }): Slip[] => {
    const address = listed.has(mint) ? null : deriveAssociatedTokenAddress(owner, mint, tokenProgram);
    return address ? [{ address, mint, program: tokenProgram, amount: "0", decimals }] : [];
  });
}

/**
 * What is in the accounts by now. `running` is what the engine has of them, in the same order: null if an account is closed,
 * undefined if it does not know, and then what the list says stands.
 */
export const settled = (owner: string, slips: readonly Slip[], running: readonly (SvmAccountRecord | null | undefined)[]): Slip[] =>
  slips.map((slip, i) => {
    const account = running[i];
    if (account === undefined) return slip;
    const now = account && parseTokenAccount(Buffer.from(account.dataBase64, "base64"), account.owner);
    return { ...slip, amount: now && now.mint === slip.mint && now.owner === owner ? String(now.amount) : "0" };
  });

/** The same accounts the way that `mergeWalletTokens` takes them. What has no decimals cannot be counted. */
export const byProgram = (slips: readonly Slip[]): RpcProgramTokenAccounts[] =>
  PROGRAMS.map((programId) => ({
    programId,
    accounts: slips.flatMap(({ program, mint, amount, decimals }) =>
      program === programId && decimals !== null ? [{ account: { owner: program, data: { parsed: { info: { mint, tokenAmount: { amount, decimals } } } } } }] : [],
    ),
  }));
