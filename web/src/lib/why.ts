import { FAULTS } from "./curve.ts";

// Turns what the chain says about a transaction that failed into a sentence.

/** Those of SOL and of the tokens, which all others call. */
const SYSTEM = "11111111111111111111111111111111";
const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const TOKEN_2022 = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
const PROGRAM = "PLafnwrJGwLXdytfQE37dTrVnjRii9gbGUkt88ioFqm";
/** Pump.fun's two programs: the one with the curves, and PumpSwap with the pools behind them. */
const PUMP = "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P";
const PUMP_SWAP = "pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA";
/** The pools of Raydium, older ones, newer ones and those with ticks, then those of Meteora, the second with bins, and those of Orca. */
const RAYDIUM = "675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8";
const CPMM = "CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C";
const CLMM = "CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK";
const DAMM = "cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG";
const DLMM = "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo";
const ORCA = "whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc";
const LAUNCHLAB = "LanMV9sAd7wArD4vJFi2qDdfnVhFxYSUg6eADduJ3uj";
const METEORA_DBC = "dbcij3LWUppWqq96dh6gJWwBifmcGfLSB5D4DuSMaqN";
/** For when the program itself is not there. */
export const CLOSED = "The pools do not answer right now. Try again later.";
const POOR = /insufficient lamports|insufficient funds|InsufficientFundsForRent|InsufficientFundsForFee|InvalidAccountForFee|no record of a prior credit|(?<!Program)AccountNotFound|debit an account but found no record/i;

const MOVED = FAULTS[11];
const SMALL = FAULTS[10];
const SOLD_OUT = "The curve is sold out, and the coin moves to its pool. Try again in a moment.";
const FEWER = "Somebody was faster, and there is not that much left. Look at the new price.";
const CHANGED = "The coin has changed in the meantime. Try again.";
const HALTED = "Pump.fun has stopped its trades for now. Try again later.";
const SHUT = "This pool does not trade right now. Try again later.";
const EMPTY = "There is not enough in your wallet for this, fees included.";

/** An account with too little in it, in the numbers of SOL and of the tokens. Whoever calls them fails with the same number. */
const INSIDE = { 1: EMPTY };

/** What the curves refuse with. */
const ON_CURVE: Record<number, string> = {
  ...INSIDE,
  6002: MOVED,
  6003: MOVED,
  6005: SOLD_OUT,
  6020: SMALL,
  6021: FEWER,
  6022: SMALL,
  6023: FEWER,
  6024: FEWER,
  6040: SMALL,
  6041: SMALL,
  6042: MOVED,
  6057: CHANGED,
  6081: SOLD_OUT,
  6094: CHANGED,
};

/** What the pools refuse with. The same numbers, but other reasons. */
const IN_POOL: Record<number, string> = {
  ...INSIDE,
  6001: SMALL,
  6002: SMALL,
  6004: MOVED,
  6016: FEWER,
  6020: HALTED,
  6021: HALTED,
  6039: SMALL,
  6040: MOVED,
  6053: CHANGED,
  6063: FEWER,
  6079: CHANGED,
};

/** What the pools of the others refuse with. 3012 is a token account that is not there, so there is nothing in it. A swap that
 *  brings all accounts it needs lacks one (3005, 6023, 6024) only if the price has gone where nobody expected it. */
const IN_VENUE: Record<string, Record<number, string>> = {
  [RAYDIUM]: { 22: SHUT, 29: SMALL, 30: MOVED, 36: FEWER, 38: EMPTY, 40: EMPTY },
  [CPMM]: { ...INSIDE, 3012: EMPTY, 6000: SHUT, 6005: MOVED, 6006: SMALL, 6012: FEWER },
  [CLMM]: { ...INSIDE, 3012: EMPTY, 6000: SHUT, 6016: FEWER, 6018: MOVED, 6020: SMALL, 6022: SMALL, 6023: MOVED, 6024: MOVED, 6035: FEWER, 6036: FEWER },
  [DAMM]: { ...INSIDE, 3012: EMPTY, 6002: MOVED, 6003: SHUT, 6006: SMALL, 6015: FEWER, 6023: FEWER, 6069: SMALL, 6075: SHUT },
  [DLMM]: { ...INSIDE, 3005: MOVED, 3012: EMPTY, 6003: MOVED, 6012: FEWER, 6037: FEWER, 6038: FEWER, 6039: SMALL, 6042: SHUT, 6112: SMALL },
  [ORCA]: { ...INSIDE, 3012: EMPTY, 6023: MOVED, 6035: SMALL, 6036: MOVED, 6038: FEWER, 6064: SHUT },
  [LAUNCHLAB]: { ...INSIDE, 3012: EMPTY, 6000: SHUT, 6001: MOVED, 6002: SMALL, 6003: SOLD_OUT, 6004: FEWER, 6005: MOVED },
  [METEORA_DBC]: { ...INSIDE, 3012: EMPTY, 6001: SHUT, 6002: MOVED, 6003: SMALL, 6004: FEWER, 6005: SOLD_OUT, 6009: MOVED },
};

/** The numbers of everybody we have words for. Any other program may mean anything by the same ones. */
const WORDS: Record<string, Record<number, string>> = {
  ...IN_VENUE,
  [PROGRAM]: FAULTS,
  [PUMP]: ON_CURVE,
  [PUMP_SWAP]: IN_POOL,
  ...Object.fromEntries([SYSTEM, TOKEN_PROGRAM, TOKEN_2022].map((program) => [program, INSIDE])),
};

/** What went wrong, as the chain says it, with the programs that the transaction calls, in its order. */
interface Refusal {
  err?: unknown;
  logs?: string[] | null;
  message?: string;
}

/** Everything that was said, the place in the transaction where it failed, and the number that the program gave there. */
function read(data: unknown): { all: string; at?: number; number?: number } {
  const { err, logs, message = "" } = (data ?? {}) as Refusal;
  const all = `${JSON.stringify(err ?? "")}\n${message}\n${(logs ?? []).join("\n")}`;
  const [, at, number] = /"InstructionError":\[(\d+),\{"Custom":(\d+)\}/.exec(all) ?? [];
  return number === undefined ? { all } : { all, at: Number(at), number: Number(number) };
}

/**
 * Whose number it is. The first program that fails is the one that refused, and those that called it fail with it. Without the
 * logs it is the one that the transaction calls at that place, as far as anybody can tell. Undefined if nobody says it.
 */
export function refuser(data: unknown, programs: readonly string[] = []): string | undefined {
  const { all, at } = read(data);
  return /Program (\w{32,44}) failed/.exec(all)?.[1] ?? (at === undefined ? undefined : programs[at] || undefined);
}

/** Why it failed. Null if there are no words for it. */
export function reason(data: unknown, programs?: readonly string[]): string | null {
  const { all, number } = read(data);
  if (POOR.test(all)) return EMPTY;
  const said = number === undefined ? undefined : WORDS[refuser(data, programs) ?? ""]?.[number];
  if (said) return said;
  if (/BlockhashNotFound|Blockhash not found|block height exceeded/i.test(all)) return "It took too long to sign. Try again.";
  if (/ProgramAccountNotFound|InvalidProgramForExecution|program that does not exist/i.test(all)) return CLOSED;
  return null;
}

/** The same for whoever has signed it. A number without words is told as what it is. */
export function why(data: unknown, programs?: readonly string[]): string {
  const { number } = read(data);
  return reason(data, programs) ?? (number === undefined ? "The chain refused it. Try again." : `The chain refused it with the number ${number}. Try again.`);
}
