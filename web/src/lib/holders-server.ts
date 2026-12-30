import "server-only";
import { bloodFullestAccounts, bloodGetAccountInfo, bloodGetMultipleAccounts, decodeMintSupplyBytes } from "./blood-chain";
import { programLabel } from "./explorer-read";
import { caughtUp, type Held, type Kind, type Owner, readHeld } from "./holders-read";
import { list, record } from "./market-read";
import { readMarketPage, readState } from "./node";
import { KINDS } from "./ours-read";
import { bytesOf, RpcError } from "./rpc";
import { isBurnAddress, isLockAccount, MARKET_PROGRAMS, PUMP_PROGRAM, SIGNS_FOR, TOKEN_2022_PROGRAM, TOKEN_PROGRAM } from "./safety-read";
import { parseJsonSafe } from "./wallet-hybrid";

// Who holds a coin. The engine knows it of every coin that it has followed from the first trade on without a gap, and what each
// of them made with it. Of all the others the state server has the accounts, filed by how much is in them.

/** So many wallets are on the page, and so many accounts are looked at for them: some wallets have more than one. */
const [MOST, LOOKED_AT] = [100, 200];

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

// ---- All of them

/** So many of the fullest accounts are read where the state server has no page about the holders, and an answer is good for
 *  everybody who asks within so many seconds. */
const [AMONG, SECONDS] = [1_000, 5];
const KIND: Record<(typeof KINDS)[number], Kind> = { wallet: "wallet", curve: "pool", pool: "pool", lock: "lock" };

/** The owners of a coin that the state server names, `which` of them: by their rank or by their address. Null if it cannot tell. */
export const askHeld = async (mint: string, which: string): Promise<Held | null> => readHeld(parseJsonSafe(await readState(`/state/holders/${mint}?${which}`, SECONDS, 4_000)));

function named(address: string, program: string | null): Pick<Owner, "kind" | "name"> {
  const [kind, name] = whatIs(address, program ?? undefined);
  // An account that belongs to itself is the safe of a program.
  if (kind === "wallet" && (program === TOKEN_PROGRAM || program === TOKEN_2022_PROGRAM)) return { kind: "vault", name };
  return { kind: name === "Burned" ? "burn" : KIND[kind], name: name ?? (kind === "curve" ? "pump.fun" : null) };
}

/** The same out of the accounts, the fullest ones first. Null if this is no coin. */
async function outOfAccounts(mint: string): Promise<Held | null> {
  const { value } = await bloodGetAccountInfo(mint);
  const facts = value && decodeMintSupplyBytes(value.owner, bytesOf(value));
  if (!facts) return null;
  const { slot, accounts } = await bloodFullestAccounts(mint, value.owner, AMONG);
  const held = new Map<string, bigint>();
  for (const { owner, amount } of accounts) if (amount) held.set(owner, (held.get(owner) ?? 0n) + amount);
  const largest = [...held].sort(([, a], [, b]) => (a < b ? 1 : a > b ? -1 : 0));
  const their = await accountsOf(largest.map(([address]) => address));
  const coins = (amount: bigint | string) => Number(amount) / 10 ** facts.decimals;
  const owners = largest.map(([address, amount], i): Owner => ({ address, coins: coins(amount), rank: null, ...their[i], ...named(address, their[i].program) }));
  // Nobody else has any if there are no more accounts, or if the last one is empty already.
  const exact = accounts.length > 0 && (accounts.length < AMONG || !accounts.at(-1)!.amount);
  return { slot, exact, supply: coins(facts.amount), count: exact ? owners.filter(({ kind }) => kind === "wallet" || kind === "vault").length : null, owners };
}

/** What lies in these wallets and whose they are, as far as somebody can tell. */
async function accountsOf(addresses: readonly string[]): Promise<Pick<Owner, "lamports" | "program">[]> {
  if (!addresses.length) return [];
  const { value, standings } = await bloodGetMultipleAccounts(addresses, "once");
  return addresses.map((_, i) => ({ lamports: value[i] === undefined || standings[i] === "once" ? null : (value[i]?.lamports ?? 0), program: value[i]?.owner ?? null }));
}

async function countHeld(mint: string): Promise<Held | null> {
  const [held, engine, about] = await Promise.all([
    askHeld(mint, `limit=${AMONG}`).then((held) => held ?? outOfAccounts(mint)).catch(() => undefined),
    readMarketPage(`/market/holders/${mint}`, SECONDS),
    readMarketPage(`/market/of/${mint}`, SECONDS),
  ]);
  const [page, row] = [parseJsonSafe(engine.text), list(list(record(parseJsonSafe(about.text)).rows)[0])];
  const now = caughtUp(held ?? null, page, Number(row[3]) * 1000);
  if (!now && held === undefined) throw new RpcError("The holders cannot be read right now");
  if (!now || now === held) return now;
  // The engine does not say what else these have, and whose they are.
  const strange = now.owners.filter(({ program }) => program === null);
  const their = new Map((await accountsOf(strange.map(({ address }) => address)).catch(() => [])).map((one, i) => [strange[i].address, one]));
  const owners = now.owners.map((one): Owner => {
    const { kind, name } = named(one.address, their.get(one.address)?.program ?? one.program);
    return { ...one, ...their.get(one.address), kind: kind === "wallet" ? one.kind : kind, name: name ?? one.name };
  });
  return { ...now, owners };
}

const counted = new Map<string, { until: number; held: Promise<Held | null> }>();
/** The thousand largest owners of a coin with what they hold, once for everybody who asks for them within a few seconds, so the
 *  table and the map say the same. Null if nobody knows the coin, and it throws if nobody can tell. */
export function readHeldBy(mint: string): Promise<Held | null> {
  const [now, had] = [Date.now(), counted.get(mint)];
  if (had && had.until > now) return had.held;
  for (const [one, { until }] of counted) if (until <= now) counted.delete(one);
  const held = countHeld(mint);
  counted.set(mint, { until: now + SECONDS * 1000, held });
  // Whoever comes next asks again if this has failed.
  held.catch(() => counted.get(mint)?.held === held && counted.delete(mint));
  return held;
}

// ---- The page of a hundred that came before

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
