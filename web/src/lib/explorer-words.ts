// What the explorer says about a transaction, in words that need no explaining.

// --- PURE_TESTABLE_BEGIN ---
import { type ExplorerInstructionSummary, type ExplorerTxDetailData, type ExplorerTxSummary, programLabel } from "./explorer-read.ts";
import { plain, short } from "./format.ts";
import { amount } from "./money.ts";

type Kind = ExplorerTxSummary["kind"];

const DID: Record<Kind, string> = { buy: "Bought", sell: "Sold", create: "Launched", funding: "Sent", transfer: "Sent", other: "Used" };
const TRIED: Record<Kind, string> = { buy: "buy", sell: "sell", create: "launch", funding: "send", transfer: "send", other: "use" };

/** What a transaction did, in one word, or what it did not manage to do. */
export const did = ({ kind, status }: { kind: Kind; status: string }) => (status === "failed" ? `Failed to ${TRIED[kind]}` : DID[kind]);

/** SOL with as many digits as say something. */
export const sol = (n: number) => (Math.abs(n) >= 1 ? amount(Number(n.toFixed(2))) : Number(n.toPrecision(3)).toFixed(9).replace(/\.?0+$/, ""));

/** `just now`, `12 seconds ago`, `3 minutes ago`, `5 days ago`. */
export function since(at: number | null, now = Date.now()): string {
  if (!at) return "";
  const seconds = Math.max(Math.floor((now - at) / 1000), 0);
  if (seconds < 2) return "just now";
  const [n, unit] = seconds < 120 ? [seconds, "second"] : seconds < 7_200 ? [Math.floor(seconds / 60), "minute"] : seconds < 172_800 ? [Math.floor(seconds / 3600), "hour"] : [Math.floor(seconds / 86_400), "day"];
  return `${n} ${unit}s ago`;
}

const WSOL = "So11111111111111111111111111111111111111112";

/** What a coin is called. One that calls itself SOL and is not goes by its address. */
export function coinName({ mint, symbol }: { mint: string | null; symbol: string | null }): string | null {
  if (!mint || mint === WSOL) return null;
  const name = plain(symbol ?? "", 14);
  return name && name.toUpperCase() !== "SOL" ? name : short(mint, 4);
}

/** Programs that every transaction needs. They say nothing about what it was for. */
const TOOLS = new Set(["System Program", "SPL Token", "Token-2022", "Associated Token", "Compute Budget", "Memo v1", "Memo v2", "Address Lookup Table", "Lighthouse"]);
const SYSTEM: Record<string, string> = { transfer: "Sent SOL", transferWithSeed: "Sent SOL", createAccount: "Opened an account", createAccountWithSeed: "Opened an account" };
const TOKEN: Record<string, string> = {
  transfer: "Sent coins", transferChecked: "Sent coins", transferCheckedWithFee: "Sent coins", syncNative: "Wrapped SOL", closeAccount: "Closed an account",
  mintTo: "Made coins", mintToChecked: "Made coins", burn: "Burned coins", burnChecked: "Burned coins", approve: "Let another wallet spend", approveChecked: "Let another wallet spend",
  initializeMint: "Made a new coin", initializeMint2: "Made a new coin", initializeAccount: "Opened an account", initializeAccount2: "Opened an account", initializeAccount3: "Opened an account",
};

/** The program that a transaction was made for, if it was for one. Whoever used one did more than send something. */
export const purpose = (tx: Pick<ExplorerTxDetailData, "programs" | "program">): string | null =>
  [...(tx.programs ?? []), tx.program].find((program) => program && !TOOLS.has(programLabel(program) ?? "")) ?? null;

/** Who gets what an instruction sends. Our RPC writes the sender first, then who allowed it, then who gets it. */
const goal = ({ program, type, accounts }: ExplorerInstructionSummary): string | null =>
  !type?.startsWith("transfer") ? null : programLabel(program) === "System Program" ? (accounts[1] ?? null) : (accounts[2] ?? null);

/** The wallet that got what was sent: who has more afterwards, else whom the transaction names. */
export function receiver(tx: Pick<ExplorerTxDetailData, "signer" | "mint" | "solChanges" | "tokenChanges" | "instructions">): string | null {
  const [most] = [...(tx.mint ? tx.tokenChanges.filter(({ mint }) => mint === tx.mint) : tx.solChanges)].filter((one) => one.delta > 0 && (one.owner ?? one.account) !== tx.signer).sort((a, b) => b.delta - a.delta);
  if (most) return most.owner ?? most.account;
  const sent = tx.instructions.filter((one) => goal(one) && (programLabel(one.program) === "System Program") === !tx.mint);
  const to = sent.length ? goal(sent[0]) : null;
  // Coins go to an account of the wallet, and whoever opened that account said whose it is.
  const opened = tx.mint && to && tx.instructions.find((one) => programLabel(one.program) === "Associated Token" && one.accounts.includes(to));
  return (opened && opened.accounts.length > 5 ? opened.accounts[5] : to) || null;
}

export interface End {
  kind: "wallet" | "coin" | "program";
  name: string;
  href: string;
  mint?: string;
}

const at = (address: string): End => {
  const label = programLabel(address);
  return { kind: label ? "program" : "wallet", name: label ?? short(address, 4), href: `/explorer/address/${address}` };
};

/** From where to where a transaction moved something. */
export function ends(tx: ExplorerTxDetailData): [from: End | null, to: End | null] {
  const wallet = tx.signer ? at(tx.signer) : null;
  const coin: End | null = tx.mint ? { kind: "coin", name: coinName(tx) ?? "SOL", href: `/screener/${tx.mint}`, mint: tx.mint } : null;
  if (tx.kind === "sell") return [coin, wallet];
  if (tx.kind === "buy" || tx.kind === "create") return [wallet, coin];
  const used = purpose(tx);
  if (used) return [wallet, { ...at(used), kind: "program" }];
  const to = receiver(tx);
  return [wallet, to ? at(to) : coin];
}

/** What one instruction did. What it is really called stands beside it on the page. */
export function told({ program, programName, type }: ExplorerInstructionSummary, kind: Kind): string {
  const name = programLabel(program) ?? programName;
  if (name === "System Program") return SYSTEM[type ?? ""] ?? "Used Solana itself";
  if (name === "SPL Token" || name === "Token-2022") return TOKEN[type ?? ""] ?? "Moved coins";
  if (name === "Associated Token") return "Opened a coin account";
  if (name === "Compute Budget") return "Set the fee";
  if (name?.startsWith("Memo")) return "Wrote a note";
  return name && (kind === "buy" || kind === "sell") ? `Traded on ${name}` : `Used ${name ?? "a program"}`;
}

/** Everybody who is in a transaction, once: who signed it first, the programs last. */
export function everyone(tx: Pick<ExplorerTxDetailData, "signer" | "signers" | "programs" | "instructions">): { address: string; signs: boolean; program: string | null }[] {
  const signers = new Set([...(tx.signer ? [tx.signer] : []), ...(tx.signers ?? [])]);
  const programs = new Set([...tx.instructions.map(({ program }) => program), ...(tx.programs ?? [])]);
  const others = tx.instructions.flatMap(({ accounts }) => accounts).filter((address) => !signers.has(address) && !programs.has(address));
  return [...new Set([...signers, ...others, ...programs])].map((address) => ({ address, signs: signers.has(address), program: programLabel(address) ?? (programs.has(address) ? "Program" : null) }));
}
// --- PURE_TESTABLE_END ---
