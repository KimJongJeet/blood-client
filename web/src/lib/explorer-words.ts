// What the explorer says about a transaction, in words that need no explaining.

// --- PURE_TESTABLE_BEGIN ---
import { type ExplorerAddressData, type ExplorerInstructionSummary, type ExplorerTxDetailData, type ExplorerTxSummary, programLabel } from "./explorer-read.ts";
import { count, plain, short } from "./format.ts";
import { amount, dollars } from "./money.ts";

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

/** Which instruction a transaction failed at, as Solana writes it down: `{"InstructionError":[1,{"Custom":6003}]}`. */
export const stumble = (err: string | null): number | null => {
  const at = err?.match(/InstructionError\W+(\d+)/)?.[1];
  return at ? Number(at) : null;
};

/** Everybody who is in a transaction, once: who signed it first, the programs last. */
export function everyone(tx: Pick<ExplorerTxDetailData, "signer" | "signers" | "programs" | "instructions">): { address: string; signs: boolean; program: string | null }[] {
  const signers = new Set([...(tx.signer ? [tx.signer] : []), ...(tx.signers ?? [])]);
  const programs = new Set([...tx.instructions.map(({ program }) => program), ...(tx.programs ?? [])]);
  const others = tx.instructions.flatMap(({ accounts }) => accounts).filter((address) => !signers.has(address) && !programs.has(address));
  return [...new Set([...signers, ...others, ...programs])].map((address) => ({ address, signs: signers.has(address), program: programLabel(address) ?? (programs.has(address) ? "Program" : null) }));
}
/** Everything an address holds in dollars, as far as it has a price. */
export function worth({ solBalance, solPrice, nvmeTokens, stats }: Pick<ExplorerAddressData, "solBalance" | "solPrice" | "nvmeTokens" | "stats">): number {
  const coins = nvmeTokens?.length ? nvmeTokens.reduce((sum, { mint, uiAmount, valueUsd }) => sum + (valueUsd ?? (mint === WSOL ? uiAmount * (solPrice ?? 0) : 0)), 0) : stats.holdingsUsd;
  return (solBalance ?? 0) * (solPrice ?? 0) + coins;
}

/** What a wallet won with its trades. Nobody knows it once a coin was sent to it, or has no price. */
export const won = ({ stats, positions }: Pick<ExplorerAddressData, "stats" | "positions">): number | null =>
  !(stats.buys + stats.sells) || positions.some((one) => one.received > 0 || (!one.buys && (one.amount ?? 1) > 0)) ? null : stats.pnlUsd;

/** The coins that are worth the most to an address, the first of them first. Its SOL is one of them. */
export function treasures({ solBalance, solPrice, nvmeTokens }: Pick<ExplorerAddressData, "solBalance" | "solPrice" | "nvmeTokens">, many = 3): string[] {
  const all = new Map([[WSOL, (solBalance ?? 0) * (solPrice ?? 0)]]);
  for (const { mint, uiAmount, valueUsd } of nvmeTokens ?? []) all.set(mint, (all.get(mint) ?? 0) + (valueUsd ?? (mint === WSOL ? uiAmount * (solPrice ?? 0) : 0)));
  return [...all].filter(([, usd]) => usd >= 0.01).sort((a, b) => b[1] - a[1]).slice(0, many).map(([mint]) => mint);
}

const SORTS: Record<string, string> = { cex: "An exchange's wallet", bridge: "A bridge", mixer: "A mixer", bot: "A bot's wallet" };

/** What an address is: its name, and one sentence. */
export function about(data: ExplorerAddressData): { title: string; lead: string } {
  const { kind, mintInfo, account } = data;
  const name = data.label ?? programLabel(data.address) ?? short(data.address, 4);
  if (kind === "mint") return { title: (mintInfo && coinName(mintInfo)) || name, lead: mintInfo?.holders ? `A coin that ${count(mintInfo.holders)} wallets hold.` : "A coin on Solana." };
  if (kind === "program") return { title: name, lead: "A program that runs on Solana." };
  const all = worth(data);
  if (kind === "pool") {
    const coin = data.nvmeTokens?.map(coinName).find(Boolean);
    return { title: coin ? `${coin} pool` : name, lead: `A pool${account?.ownerName ? ` on ${account.ownerName}` : ""}${all >= 0.01 ? `, worth ${dollars(all)}` : ""}.` };
  }
  const what = SORTS[data.labelKind ?? ""] ?? "A wallet";
  return { title: name, lead: all >= 0.01 ? `${what}, worth ${dollars(all)}.` : `${what}, and it is empty.` };
}
// --- PURE_TESTABLE_END ---
