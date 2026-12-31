import { ComputeBudgetProgram, SystemProgram } from "@solana/web3.js";
import { ASSOCIATED, PROGRAM, TOKEN, TOKEN_2022 } from "./amm.ts";
import { PUMP, PUMP_SWAP } from "./pump-trade.ts";
import { CLMM, CPMM, DAMM, DLMM, ORCA, RAYDIUM } from "./venue-trade.ts";

/** Raydium LaunchLab and Meteora Dynamic Bonding Curve programs. */
const LAUNCHLAB = "LanMV9sAd7wArD4vJFi2qDdfnVhFxYSUg6eADduJ3uj";
const DBC = "dbcij3LWUppWqq96dh6gJWwBifmcGfLSB5D4DuSMaqN";

/** Our own AMM, pump.fun curves and pools, Raydium and Meteora pools and launch curves, and Orca pools. */
export const SWAPS: readonly string[] = [
  PROGRAM,
  PUMP,
  PUMP_SWAP,
  RAYDIUM,
  CPMM,
  CLMM,
  DAMM,
  DLMM,
  ORCA,
  LAUNCHLAB,
  DBC,
].map(String);

const SYSTEM_PROGRAM = SystemProgram.programId.toBase58();
const TOKEN_PROGRAM = TOKEN.toBase58();
const TOKEN_2022_PROGRAM = TOKEN_2022.toBase58();
const ATA_PROGRAM = ASSOCIATED.toBase58();
const COMPUTE_BUDGET_PROGRAM = ComputeBudgetProgram.programId.toBase58();

/** Programs allowed in pure SOL/SPL transfer transactions (Instant Wallet deposits and withdrawals). */
export const TRANSFER_ONLY_PROGRAMS: readonly string[] = [
  SYSTEM_PROGRAM,
  TOKEN_PROGRAM,
  TOKEN_2022_PROGRAM,
  ATA_PROGRAM,
  COMPUTE_BUDGET_PROGRAM,
];

const SWAP_SET = new Set<string>(SWAPS);
const TRANSFER_ALLOWED_SET = new Set<string>(TRANSFER_ONLY_PROGRAMS);
const TRANSFER_CORE_SET = new Set<string>([SYSTEM_PROGRAM, TOKEN_PROGRAM, TOKEN_2022_PROGRAM]);

/**
 * Checks whether a transaction's invoked program IDs are allowed to be broadcast through `/api/send`.
 * Permits any transaction invoking a known swap program, or a pure SOL/SPL transfer transaction whose
 * instructions only use System, Token, Token-2022, ATA, and ComputeBudget programs with at least one
 * System, Token, or Token-2022 instruction.
 */
export function isAllowedSendPrograms(programs: string[]): boolean {
  if (programs.length === 0) return false;
  if (programs.some((program) => SWAP_SET.has(program))) return true;
  return (
    programs.every((program) => TRANSFER_ALLOWED_SET.has(program)) &&
    programs.some((program) => TRANSFER_CORE_SET.has(program))
  );
}
