import "server-only";
import { bloodFullestAccounts, bloodGetAccountInfo, bloodGetMultipleAccounts, decodeMintSupplyBytes } from "./blood-chain";
import { programLabel } from "./explorer-read";
import { list, record } from "./market-read";
import { readMarketPage } from "./node";
import { KINDS } from "./ours-read";
import { bytesOf } from "./rpc";
import { isBurnAddress, isLockAccount, MARKET_PROGRAMS, METEORA_DAMM_PROGRAM, PUMP_PROGRAM, RAYDIUM_AMM_PROGRAM, RAYDIUM_CPMM_PROGRAM } from "./safety-read";
import { parseJsonSafe } from "./wallet-hybrid";

// Who holds a coin. The engine knows it of every coin that it has followed from the first trade on without a gap, and what each
// of them made with it. Of all the others the state server has the accounts, filed by how much is in them.

/** So many wallets are on the page, and so many accounts are looked at for them: some wallets have more than one. */
const [MOST, LOOKED_AT] = [100, 200];

/** These sign for every pool of their program, so what is in the pools is theirs. */
const SIGNS_FOR: Record<string, string> = {
  "5Q544fKrFoe6tsEbD7S8EmxGTJYAKtTVhAW5Q5pge4j1": RAYDIUM_AMM_PROGRAM,
  GpMZbSM2GgvTKHJirzeGfMFoaZ8UR2X7F4v8vHTvxFbL: RAYDIUM_CPMM_PROGRAM,
  HLnpSz9h2S4hiLQ43rnSD9XkcUThA7B8hQMKmDaiTLcC: METEORA_DAMM_PROGRAM,
  WLHv2UAZm6z4KyaaELi5pjdbJh6RESMva1Rnn8pJVVh: "LanMV9sAd7wArD4vJFi2qDdfnVhFxYSUg6eADduJ3uj",
};

/** What a holder is, and its name if it is no wallet. `program` is the one that its own account belongs to. */
function whatIs(holder: string, program?: string): [kind: (typeof KINDS)[number], name: string | null] {
  if (isBurnAddress(holder)) return ["lock", "Burned"];
  if (isLockAccount(holder, program)) return ["lock", "Locked"];
  const market = SIGNS_FOR[holder] ?? program ?? "";
  if (market === PUMP_PROGRAM) return ["curve", null];
  return MARKET_PROGRAMS.has(market) ? ["pool", programLabel(market) ?? "Pool"] : ["wallet", null];
}

/** A page like that of the engine, out of the accounts. It says what the wallets hold and nothing about what they did. Null if this is no coin. */
async function fromAccounts(mint: string, price: unknown): Promise<string | null> {
  const { value } = await bloodGetAccountInfo(mint);
  const facts = value && decodeMintSupplyBytes(value.owner, bytesOf(value));
  if (!facts) return null;
  const { slot, accounts } = await bloodFullestAccounts(mint, value.owner, LOOKED_AT);
  const held = new Map<string, bigint>();
  for (const { owner, amount } of accounts) if (amount) held.set(owner, (held.get(owner) ?? 0n) + amount);
  const largest = [...held].sort(([, a], [, b]) => (a < b ? 1 : a > b ? -1 : 0)).slice(0, MOST);
  const { value: their, standings } = await bloodGetMultipleAccounts(largest.map(([holder]) => holder), "once");
  const coins = (amount: bigint | string) => Number(amount) / 10 ** facts.decimals;
  const wallets = largest.map(([holder, amount], i) => {
    const [kind, name] = whatIs(holder, their[i]?.owner);
    const sol = their[i] === undefined || standings[i] === "once" ? null : (their[i]?.lamports ?? 0) / 1e9;
    return [holder, KINDS.indexOf(kind), coins(amount), null, null, null, null, null, null, 0, sol, name];
  });
  return JSON.stringify({ at: Math.floor(Date.now() / 1000), whole: 0, held: 1, knownSlot: slot, supply: coins(facts.amount), price: price ?? null, wallets });
}

/** The engine's page as it is, but a lock is no wallet there either. */
function withLocks(text: string, page: Record<string, unknown>): string {
  const isLock = (row: unknown) => isLockAccount(String(list(row)[0]));
  const rows = list(page.wallets);
  return rows.some(isLock) ? JSON.stringify({ ...page, wallets: rows.map((row) => (isLock(row) ? [list(row)[0], KINDS.indexOf("lock"), ...list(row).slice(2)] : row)) }) : text;
}

/** The largest holders of a coin, asked for at most once in `seconds`: the page of the engine if it knows them all, or one out of
 *  the accounts. Null if nobody knows the coin, undefined if nobody answers. */
export async function readHolders(mint: string, seconds: number): Promise<string | null | undefined> {
  const { text } = await readMarketPage(`/market/holders/${mint}`, seconds);
  const page = record(parseJsonSafe(text));
  if (text && page.whole === 1) return withLocks(text, page);
  try {
    return (await fromAccounts(mint, page.price)) ?? text ?? null;
  } catch {
    // The engine may know nothing of a coin that is there all the same.
    return text ?? undefined;
  }
}
