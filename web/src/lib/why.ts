import { FAULTS } from "./curve.ts";

// Turns what the chain says about a transaction that failed into a sentence.

const PROGRAM = "PLafnwrJGwLXdytfQE37dTrVnjRii9gbGUkt88ioFqm";
/** Pump.fun's two programs: the one with the curves, and PumpSwap with the pools behind them. */
const PUMP = "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P";
const PUMP_SWAP = "pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA";
/** For when the program itself is not there. */
export const CLOSED = "The pools do not answer right now. Try again later.";
const POOR = /insufficient lamports|insufficient funds|InsufficientFundsForRent|InsufficientFundsForFee|InvalidAccountForFee|no record of a prior credit|(?<!Program)AccountNotFound|debit an account but found no record/i;

const MOVED = FAULTS[11];
const SMALL = FAULTS[10];
const SOLD_OUT = "The curve is sold out, and the coin moves to its pool. Try again in a moment.";
const FEWER = "Somebody was faster, and there is not that much left. Look at the new price.";
const CHANGED = "The coin has changed in the meantime. Try again.";
const HALTED = "Pump.fun has stopped its trades for now. Try again later.";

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
  if (POOR.test(all)) return "There is not enough in your wallet for this, fees included.";
  const said = (by(PROGRAM) ? FAULTS : by(PUMP) ? ON_CURVE : by(PUMP_SWAP) ? IN_POOL : EITHER)[code];
  if (said) return said;
  if (/BlockhashNotFound|Blockhash not found|block height exceeded/i.test(all)) return "It took too long to sign. Try again.";
  if (/ProgramAccountNotFound|InvalidProgramForExecution|program that does not exist/i.test(all)) return CLOSED;
  return "The chain refused it. Try again.";
}
