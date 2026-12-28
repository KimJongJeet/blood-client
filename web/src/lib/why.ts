import { FAULTS } from "./curve";

// Turns what the chain says about a transaction that failed into a sentence.

const PROGRAM = "PLafnwrJGwLXdytfQE37dTrVnjRii9gbGUkt88ioFqm";
/** For when the program itself is not there. */
export const CLOSED = "The pools do not answer right now. Try again later.";
const POOR = /insufficient lamports|insufficient funds|InsufficientFundsForRent|InsufficientFundsForFee|InvalidAccountForFee|no record of a prior credit|(?<!Program)AccountNotFound|debit an account but found no record/i;
/** Jupiter's own number for a price that moved too far. */
const MOVED = 6001;

/** `programs` are those the transaction calls, in order, to know whose number a refusal is. */
export function why(data: unknown, programs?: string[]): string {
  const { err, logs = [], message = "" } = (data ?? {}) as { err?: unknown; logs?: string[]; message?: string };
  const all = `${JSON.stringify(err ?? "")}\n${message}\n${(logs ?? []).join("\n")}`;
  const [, at, code] = /"InstructionError":\[(\d+),\{"Custom":(\d+)\}/.exec(all) ?? [];
  const ours = all.includes(`Program ${PROGRAM} failed: custom program error`) || (code !== undefined && programs?.[Number(at)] === PROGRAM);
  // A token program that refuses inside a call gives its own number: 1 is an account with too little in it.
  if (POOR.test(all)) return "There is not enough in your wallet for this, fees included.";
  if (ours && FAULTS[Number(code)]) return FAULTS[Number(code)];
  if (Number(code) === MOVED) return FAULTS[11];
  if (/BlockhashNotFound|Blockhash not found|block height exceeded/i.test(all)) return "It took too long to sign. Try again.";
  if (/ProgramAccountNotFound|InvalidProgramForExecution|program that does not exist/i.test(all)) return CLOSED;
  return "The chain refused it. Try again.";
}
