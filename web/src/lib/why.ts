import { FAULTS } from "./curve.ts";

// Turns what the chain says about a transaction that failed into a sentence.

const PROGRAM = "PLafnwrJGwLXdytfQE37dTrVnjRii9gbGUkt88ioFqm";
/** Pump.fun's two programs: the one with the curves, and PumpSwap with the pools behind them. */
const PUMP = "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P";
const PUMP_SWAP = "pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA";
/** The pools of Raydium, older ones, newer ones and those with ticks, then those of Meteora, the second with bins. */
const RAYDIUM = "675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8";
const CPMM = "CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C";
const CLMM = "CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK";
const DAMM = "cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG";
const DLMM = "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo";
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

/** What the curves refuse with. */
const ON_CURVE: Record<number, string> = {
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
  [CPMM]: { 3012: EMPTY, 6000: SHUT, 6005: MOVED, 6006: SMALL, 6012: FEWER },
  [CLMM]: { 3012: EMPTY, 6000: SHUT, 6016: FEWER, 6018: MOVED, 6020: SMALL, 6022: SMALL, 6023: MOVED, 6024: MOVED, 6035: FEWER, 6036: FEWER },
  [DAMM]: { 3012: EMPTY, 6002: MOVED, 6003: SHUT, 6006: SMALL, 6015: FEWER, 6023: FEWER, 6069: SMALL, 6075: SHUT },
  [DLMM]: { 3005: MOVED, 3012: EMPTY, 6003: MOVED, 6012: FEWER, 6037: FEWER, 6038: FEWER, 6039: SMALL, 6042: SHUT, 6112: SMALL },
  [LAUNCHLAB]: { 3012: EMPTY, 6000: SHUT, 6001: MOVED, 6002: SMALL, 6003: SOLD_OUT, 6004: FEWER, 6005: MOVED },
  [METEORA_DBC]: { 3012: EMPTY, 6001: SHUT, 6002: MOVED, 6003: SMALL, 6004: FEWER, 6005: SOLD_OUT, 6009: MOVED },
};

/** For when nobody says whose number it is. Where both have one, the likelier reason of the two. */
const EITHER: Record<number, string> = { ...IN_POOL, ...ON_CURVE, 6040: MOVED };

/** `programs` are those the transaction calls, in order, to know whose number a refusal is. */
export function why(data: unknown, programs?: string[]): string {
  const { err, logs = [], message = "" } = (data ?? {}) as { err?: unknown; logs?: string[]; message?: string };
  const all = `${JSON.stringify(err ?? "")}\n${message}\n${(logs ?? []).join("\n")}`;
  const [, at, number] = /"InstructionError":\[(\d+),\{"Custom":(\d+)\}/.exec(all) ?? [];
  const code = Number(number);
  const by = (program: string) => all.includes(`Program ${program} failed: custom program error`) || (number !== undefined && programs?.[Number(at)] === program);
  // A token program that refuses inside a call gives its own number: 1 is an account with too little in it.
  if (POOR.test(all)) return EMPTY;
  const venue = Object.keys(IN_VENUE).find(by);
  const said = (by(PROGRAM) ? FAULTS : by(PUMP) ? ON_CURVE : by(PUMP_SWAP) ? IN_POOL : venue ? IN_VENUE[venue] : EITHER)[code];
  if (said) return said;
  if (/BlockhashNotFound|Blockhash not found|block height exceeded/i.test(all)) return "It took too long to sign. Try again.";
  if (/ProgramAccountNotFound|InvalidProgramForExecution|program that does not exist/i.test(all)) return CLOSED;
  return "The chain refused it. Try again.";
}
