import "server-only";
import { readAccounts, type Servers } from "./account-read";
import { bloodAccountsOf, bloodFullestAccounts, bloodGetAccountInfo, bloodGetMultipleAccounts, decodeMintSupplyBytes } from "./blood-chain";
import { deriveAssociatedTokenAddress } from "./blood-rpc";
import { programLabel } from "./explorer-read";
import { MAYHEM_AGENT, MAYHEM_NAME } from "./forensics/known";
import { caughtUp, type Held, type Kind, type Owner, readHeld, timeOf } from "./holders-read";
import { list, record } from "./market-read";
import { postState, readMarketPage, readState } from "./node";
import { KINDS } from "./ours-read";
import { bytesOf, RpcError } from "./rpc";
import { isBurnAddress, isLockAccount, MARKET_PROGRAMS, PUMP_PROGRAM, SIGNS_FOR, TOKEN_2022_PROGRAM, TOKEN_PROGRAM } from "./safety-read";
import { slotPace } from "./slot-pace";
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
  if (address === MAYHEM_AGENT) return { kind: "vault", name: MAYHEM_NAME };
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
  return { slot, at: null, pace: null, exact, supply: coins(facts.amount), count: exact ? owners.filter(({ kind }) => kind === "wallet" || kind === "vault").length : null, owners };
}

/** What lies in these wallets and whose they are, as far as somebody can tell. */
async function accountsOf(addresses: readonly string[]): Promise<Pick<Owner, "lamports" | "program">[]> {
  if (!addresses.length) return [];
  const { value, standings } = await bloodGetMultipleAccounts(addresses, "once");
  return addresses.map((_, i) => ({ lamports: value[i] === undefined || standings[i] === "once" ? null : (value[i]?.lamports ?? 0), program: value[i]?.owner ?? null }));
}

/** What a wallet is and how many SOL are in it, without a word about its coins. Null if it cannot be read right now. */
export async function readWhose(address: string): Promise<Owner | null> {
  const [its] = await accountsOf([address]).catch(() => []);
  return its ? { address, coins: 0, rank: null, ...its, ...named(address, its.program) } : null;
}

const STATE: Servers = { engine: async () => null, state: async (addresses, ms) => parseJsonSafe(await postState("/state/accounts", addresses, ms)) };

const kinds = new Map<string, { program: string; decimals: number }>();
/** Which program a coin belongs to, and how it is divided. Neither ever changes. Null if this is no coin. */
async function kindOf(mint: string) {
  const had = kinds.get(mint);
  if (had) return had;
  const { value } = await bloodGetAccountInfo(mint, "once");
  const facts = value && decodeMintSupplyBytes(value.owner, bytesOf(value));
  if (!facts) return null;
  if (kinds.size >= 1_000) kinds.delete(kinds.keys().next().value!);
  const kind = { program: value.owner, decimals: facts.decimals };
  kinds.set(mint, kind);
  return kind;
}
/** How much is in the account of a coin. */
const amountIn = (data: string | undefined, decimals: number) => {
  const bytes = Buffer.from(data ?? "", "base64");
  return bytes.length < 72 ? 0 : Number(bytes.readBigUInt64LE(64)) / 10 ** decimals;
};

/** What some wallets have of a coin that is too new for any account to be filed: all that is known then is the one that a wallet gets for its
 *  first purchase. Of an older coin somebody may keep it in another one, so this throws. */
async function outOfTheirs(mint: string, owners: readonly string[]): Promise<Owner[]> {
  const kind = await kindOf(mint);
  if (!kind) return [];
  const [{ values }, filed] = await Promise.all([
    readAccounts(STATE, owners.map((owner) => ({ address: deriveAssociatedTokenAddress(owner, mint, kind.program), needs: "then" }))),
    bloodFullestAccounts(mint, kind.program, 1),
  ]);
  if (filed.accounts.length) throw new RpcError("These wallets cannot be read right now");
  return owners.flatMap((address, i): Owner[] => (values[i] ? [{ address, coins: amountIn(values[i].value?.dataBase64, kind.decimals), rank: null, lamports: null, program: null, kind: "wallet", name: null, slot: values[i].slot }] : []));
}

/** What one wallet has right now, in all of its accounts, read the way they are before a swap. Null if nobody can vouch for it. */
export async function readNow(mint: string, owner: string): Promise<{ coins: number; slot: number } | null> {
  const kind = await kindOf(mint);
  if (!kind) return null;
  // The one that it gets for its first purchase may be too new to be filed.
  const first = deriveAssociatedTokenAddress(owner, mint, kind.program);
  const read = (accounts: readonly string[]) => bloodGetMultipleAccounts(accounts, "then");
  const [filed, its] = await Promise.all([bloodAccountsOf(owner, mint), read([first])]);
  const others = filed.filter((address) => address !== first);
  if (others.length > MOST) return null;
  const all = others.length ? [its, await read(others)] : [its];
  if (all.some(({ standings }) => standings.some((one) => one !== "now"))) return null;
  return { coins: all.flatMap(({ value }) => value).reduce((sum, one) => sum + amountIn(one?.data[0], kind.decimals), 0), slot: Math.min(...all.map(({ slot }) => slot)) };
}

/** What these wallets have of a coin, and what else is in them. Whoever has none of it is there with nothing. Throws if nobody can tell. */
export async function readOwners(mint: string, owners: readonly string[]): Promise<Owner[]> {
  if (!owners.length) return [];
  const [page, wallets] = await Promise.all([askHeld(mint, `owners=${owners.join()}`), accountsOf(owners).catch(() => [])]);
  const their = new Map(page?.owners.map((one) => [one.address, { ...one, slot: page.slot }]));
  const found = page ? owners.map((address): Owner => their.get(address) ?? { address, coins: 0, rank: null, lamports: null, program: null, kind: "wallet", name: null, slot: page.slot }) : await outOfTheirs(mint, owners);
  const more = new Map(owners.map((address, i) => [address, wallets[i]]));
  return found.map((one) => ({ ...one, lamports: one.lamports ?? more.get(one.address)?.lamports ?? null, ...(page || !more.get(one.address) ? {} : named(one.address, more.get(one.address)!.program)) }));
}

async function countHeld(mint: string): Promise<Held | null> {
  const [held, engine, about, pace] = await Promise.all([
    askHeld(mint, `limit=${AMONG}`).then((held) => held ?? outOfAccounts(mint)).catch(() => undefined),
    readMarketPage(`/market/holders/${mint}`, SECONDS),
    readMarketPage(`/market/of/${mint}`, SECONDS),
    slotPace(),
  ]);
  const [page, row] = [parseJsonSafe(engine.text), list(list(record(parseJsonSafe(about.text)).rows)[0])];
  const now = caughtUp(held ?? null, page, Number(row[3]) * 1000, pace, Number(row[20]) * 1000 || Infinity);
  if (!now && held === undefined) throw new RpcError("The holders cannot be read right now");
  if (!now || now === held) return now && { ...now, pace, at: timeOf(now.slot, page ?? parseJsonSafe(about.text), pace) };
  // The engine does not say what else these have, and whose they are.
  const strange = now.owners.filter(({ program }) => program === null);
  const their = new Map((await accountsOf(strange.map(({ address }) => address)).catch(() => [])).map((one, i) => [strange[i].address, one]));
  const owners = now.owners.map((one): Owner => {
    const { kind, name } = named(one.address, their.get(one.address)?.program ?? one.program);
    return { ...one, ...their.get(one.address), kind: kind === "wallet" ? one.kind : kind, name: name ?? one.name };
  });
  return { ...now, count: now.count === null ? null : owners.filter(({ kind }) => kind === "wallet" || kind === "vault").length, owners };
}

const counted = new Map<string, { until: number; held: Promise<Held | null>; last: Held | null }>();
/** So long the last count is kept for those who can do with it. */
const LAST_MS = 60_000;
/** The thousand largest owners of a coin with what they hold, once for everybody who asks for them within a few seconds, so the
 *  table and the map say the same. Null if nobody knows the coin, and it throws if nobody can tell. With `lastWillDo`
 *  nobody waits while they are counted anew. */
export function readHeldBy(mint: string, lastWillDo = false): Promise<Held | null> {
  const [now, had] = [Date.now(), counted.get(mint)];
  const isNew = had && had.until > now;
  const held = isNew ? had.held : countHeld(mint);
  if (!isNew) {
    for (const [one, { until }] of counted) if (until + LAST_MS <= now) counted.delete(one);
    const last = had && had.until + LAST_MS > now ? had.last : null;
    counted.set(mint, { until: now + SECONDS * 1000, held, last });
    const settle = (end: (one: NonNullable<typeof had>) => void) => {
      const one = counted.get(mint);
      if (one?.held === held) end(one);
    };
    // Whoever comes next asks again if this has failed.
    held.then((held) => settle((one) => void (one.last = held)), () => settle((one) => void (one.until = 0)));
  }
  const last = lastWillDo ? had?.last : null;
  return last ? Promise.resolve(last) : held;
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
