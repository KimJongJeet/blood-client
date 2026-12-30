import "server-only";
import { readAccounts, type Servers, type Standing, type Want } from "./account-read";
import { base58 } from "./base58";
import { type DecodedMintSupply, decodeMintSupplyBytes } from "./blood-chain-pure";
import { type BloodSource, isPlainObject, mergeBloodSources, type SvmAccountRecord } from "./blood-rpc";
import { callBloodRpc } from "./blood-rpc-server";
import { postMarket, postState, readState } from "./node";
import { type Account, bytesOf, rpc, RpcError, rpcSlowly } from "./rpc";
import { parseJsonSafe } from "./wallet-hybrid";

// What this site's own pages read from the chain, out of our two servers: the price engine first, which runs the blocks as
// they come in, then the state server, which knows every account. Every value comes with the slot at which it is right.

export { type DecodedMintSupply, decodeMintSupplyBytes };

const MAX_SIGNATURES_BATCH = 256;

const SERVERS: Servers = {
  engine: async (addresses, timeoutMs) => parseJsonSafe(await postMarket("/market/rpc/accounts", addresses, timeoutMs)),
  state: async (addresses, timeoutMs) => parseJsonSafe(await postState("/state/accounts", addresses, timeoutMs)),
};

export interface BloodAccountInfo {
  data: [string, "base64"];
  owner: string;
  lamports: number;
  executable: boolean;
}

export interface BloodAccountResult {
  value: BloodAccountInfo | null;
  /** How good this is, and the slot at which it is right. */
  standing: Standing;
  slot: number;
  source: BloodSource;
  rpcCalls: number;
}

export interface BloodAccountsBatchResult {
  /** Null where there is no account, undefined where neither of our servers can tell right now. */
  value: (BloodAccountInfo | null | undefined)[];
  /** How good each of them is. */
  standings: (Standing | undefined)[];
  /** The slot at which all of them are right: that of the oldest one. */
  slot: number;
  source: BloodSource;
  rpcCalls: number;
}

export interface BloodBalanceResult {
  value: number;
  slot: number;
  source: BloodSource;
  rpcCalls: number;
}

export interface BloodParsedTokenAccount {
  pubkey: string;
  account: {
    owner: string;
    lamports?: number;
    executable?: boolean;
    space?: number;
    rentEpoch?: number;
    data: {
      parsed: {
        info: {
          mint: string;
          owner?: string;
          state?: string;
          isNative?: boolean;
          tokenAmount: {
            amount: string;
            decimals: number;
            uiAmount?: number | null;
            uiAmountString?: string;
          };
        };
        type?: string;
      };
      program?: string;
      space?: number;
    };
  };
}

export interface BloodTokenAccountsResult {
  value: BloodParsedTokenAccount[];
  source: BloodSource;
  rpcCalls: number;
}

export interface BloodSignatureStatus {
  slot: number;
  confirmations: number | null;
  err: unknown;
  confirmationStatus: "processed" | "confirmed" | "finalized" | null;
  status?: { Ok: null } | { Err: unknown };
}

export interface BloodSignatureStatusesResult {
  value: (BloodSignatureStatus | null)[];
  source: BloodSource;
  rpcCalls: number;
}

export interface BloodTokenSupplyResult {
  value: {
    amount: string;
    decimals: number;
  };
  source: BloodSource;
  rpcCalls: number;
}

export interface BloodBlockhashResult {
  blockhash: string;
  source: BloodSource;
  rpcCalls: number;
}

const infoOf = ({ dataBase64, owner, lamports, executable }: SvmAccountRecord): BloodAccountInfo => ({ data: [dataBase64, "base64"], owner, lamports, executable });

function normalizeSignatureStatus(raw: unknown): BloodSignatureStatus | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const slot =
    typeof rec.slot === "number" && Number.isFinite(rec.slot) && rec.slot >= 0
      ? Math.floor(rec.slot)
      : 0;
  const confirmations =
    typeof rec.confirmations === "number" && Number.isFinite(rec.confirmations)
      ? Math.floor(rec.confirmations)
      : null;
  const cs = rec.confirmationStatus;
  const confirmationStatus: "processed" | "confirmed" | "finalized" | null =
    cs === "processed" || cs === "confirmed" || cs === "finalized" ? cs : null;
  const err = rec.err !== undefined ? rec.err : null;
  const status =
    typeof rec.status === "object" && rec.status !== null && !Array.isArray(rec.status)
      ? (rec.status as { Ok: null } | { Err: unknown })
      : err === null
        ? { Ok: null }
        : { Err: err };

  return {
    slot,
    confirmations,
    err,
    confirmationStatus,
    status,
  };
}

async function readFrom(wants: readonly Want[], together = false): Promise<BloodAccountsBatchResult> {
  const { newest, values } = await readAccounts(SERVERS, wants, together);
  const readings = values.filter((one) => one !== undefined);
  return {
    value: values.map((one) => one && (one.value && infoOf(one.value))),
    standings: values.map((one) => one?.standing),
    slot: Math.min(newest, ...readings.map(({ slot }) => slot)),
    source: readings.length ? mergeBloodSources(readings.map(({ source }) => source)) : "blood-state",
    rpcCalls: 0,
  };
}

/**
 * Reads any number of accounts. Unless told otherwise each one is right at a slot of the last minute. For what hardly ever
 * changes, like a mint, `once` does, which is answered as well while a snapshot is still loading.
 */
export function bloodGetMultipleAccounts(addresses: readonly string[], needs: Standing = "then"): Promise<BloodAccountsBatchResult> {
  return readFrom(addresses.map((address) => ({ address, needs })));
}

/** Reads one account, and throws if nobody can tell what is there. */
export async function bloodGetAccountInfo(address: string, needs: Standing = "then"): Promise<BloodAccountResult> {
  const { value: [value], standings: [standing], ...rest } = await bloodGetMultipleAccounts([address], needs);
  if (value === undefined || !standing) throw new RpcError("This account cannot be read right now");
  return { value, standing, ...rest };
}

/** Whether the state server has filed every account there is by its program. */
async function everyoneIsFiled(): Promise<boolean> {
  const health = parseJsonSafe(await readState("/state/health", 20));
  return isPlainObject(health) && health.snapshotReady === true;
}

/**
 * The accounts of a program that are `size` long and have these addresses in them, each with its bytes from `from` to `to`.
 * Throws if there seem to be none while not every account is filed yet: that says nothing. Of a program with millions of
 * accounts this takes our state many seconds, and for that there is `by`.
 */
export async function bloodFindAccounts(program: string, size: number, holds: readonly (readonly [at: number, address: string])[] = [], from = 0, to = 0, by: typeof rpc = rpc): Promise<{ address: string; data: Buffer }[]> {
  const { accounts } = await by<{ accounts: { pubkey: string; account: Account }[] }>("getProgramAccountsV2", program, {
    encoding: "base64",
    commitment: "confirmed",
    filters: [{ dataSize: size }, ...holds.map(([offset, bytes]) => ({ memcmp: { offset, bytes } }))],
    dataSlice: { offset: from, length: to - from },
    limit: 1_000,
  });
  if (!accounts.length && !(await everyoneIsFiled())) throw new RpcError("The accounts of this program cannot be read right now");
  return accounts.map(({ pubkey, account }) => ({ address: pubkey, data: bytesOf(account) }));
}

/** The accounts with the most of a coin in them, the fullest one first: where and whose they are, how much is in there, and at which slot.
 *  Throws if there seem to be none while not every account is filed yet. */
export async function bloodFullestAccounts(mint: string, program: string, most: number): Promise<{ slot: number; accounts: { address: string; owner: string; amount: bigint }[] }> {
  // The state server has the accounts of a coin in this order. The mint comes first in them, and then what is asked for here.
  const { context, value } = await rpc<{ context: { slot: number }; value: { accounts: { pubkey: string; account: Account }[] } }>("getProgramAccountsV2", program, {
    encoding: "base64",
    commitment: "confirmed",
    withContext: true,
    filters: [{ memcmp: { offset: 0, bytes: mint } }],
    dataSlice: { offset: 32, length: 40 },
    limit: most,
  });
  if (!value.accounts.length && !(await everyoneIsFiled())) throw new RpcError("The accounts of this coin cannot be read right now");
  const read = value.accounts.map(({ pubkey, account }) => ({ address: pubkey, bytes: bytesOf(account) }));
  return { slot: context.slot, accounts: read.map(({ address, bytes }) => ({ address, owner: base58(bytes.subarray(0, 32)), amount: bytes.readBigUInt64LE(32) })) };
}

/** What the engine has of these as they are right now, and undefined for the rest. Nobody is waited for. */
export async function bloodReadRunning(addresses: readonly string[]): Promise<(SvmAccountRecord | null | undefined)[]> {
  const { values } = await readAccounts({ ...SERVERS, state: async () => null }, addresses.map((address) => ({ address, needs: "now" })));
  return values.map((one) => one && one.value);
}

/**
 * Reads the accounts behind a price, all as they were at one and the same moment: right now, or at the last layer of the
 * snapshot, a minute ago at most, while the engine is fetching what it lacks. Of those in `still`, which hardly ever change,
 * an older value will do.
 */
export function bloodReadQuoteAccounts(addresses: readonly string[], still: readonly string[] = []): Promise<BloodAccountsBatchResult> {
  const calm = new Set(still);
  return readFrom(addresses.map((address) => ({ address, needs: calm.has(address) ? "once" : "then" })), true);
}

/** What a wallet has in lamports, and at which slot. Throws if nobody can tell. */
export async function bloodGetBalance(address: string): Promise<BloodBalanceResult> {
  const { value, ...rest } = await bloodGetAccountInfo(address);
  return { value: value?.lamports ?? 0, ...rest };
}

/** Fetches SPL Token / Token-2022 accounts owned by `owner` through Blood RPC. */
export async function bloodGetTokenAccountsByOwner(
  owner: string,
  filter: { programId: string } | { mint: string },
  config?: Record<string, unknown>,
): Promise<BloodTokenAccountsResult> {
  const res = await callBloodRpc<{ context?: { slot?: number }; value?: unknown[] }>(
    "getTokenAccountsByOwner",
    [owner, filter, { encoding: "jsonParsed", commitment: "confirmed", ...config }],
  );
  const value = Array.isArray(res.value?.value)
    ? (res.value.value as BloodParsedTokenAccount[])
    : [];
  return {
    value,
    source: res.source,
    rpcCalls: res.rpcCalls,
  };
}

/**
 * Fetches confirmation statuses for one or more transaction signatures through Blood RPC,
 * automatically chunking > 256 signatures in parallel and preserving exact input order.
 */
export async function bloodGetSignatureStatuses(
  signatures: readonly string[],
): Promise<BloodSignatureStatusesResult> {
  if (signatures.length === 0) {
    return { value: [], source: "blood-svm", rpcCalls: 0 };
  }

  const chunks: string[][] = [];
  for (let i = 0; i < signatures.length; i += MAX_SIGNATURES_BATCH) {
    chunks.push(signatures.slice(i, i + MAX_SIGNATURES_BATCH));
  }

  const batchResults = await Promise.all(
    chunks.map((chunk) =>
      callBloodRpc<{ context?: { slot?: number }; value?: unknown[] }>("getSignatureStatuses", [
        chunk,
        { searchTransactionHistory: true },
      ]),
    ),
  );

  const values: (BloodSignatureStatus | null)[] = [];
  const sources: BloodSource[] = [];
  let totalRpcCalls = 0;

  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i];
    const batchRes = batchResults[i];
    const rawValues = Array.isArray(batchRes.value?.value) ? batchRes.value.value : [];
    for (let j = 0; j < chunk.length; j++) {
      values.push(normalizeSignatureStatus(rawValues[j] ?? null));
    }
    sources.push(batchRes.source);
    totalRpcCalls += batchRes.rpcCalls;
  }

  return {
    value: values,
    source: mergeBloodSources(sources),
    rpcCalls: totalRpcCalls,
  };
}

/**
 * Resolves a mint's total token supply and decimals at 0 RPC whenever Blood SVM RAM or Level 3 Blood State NVMe
 * holds the mint account, falling back to `getTokenSupply` RPC only if the account is missing or undecodable.
 */
export async function bloodGetTokenSupply(mint: string): Promise<BloodTokenSupplyResult> {
  const res = await bloodGetAccountInfo(mint).catch(() => null);
  if (res?.value) {
    const decoded = decodeMintSupplyBytes(res.value.owner, bytesOf(res.value));
    if (decoded) {
      return {
        value: decoded,
        source: res.source,
        rpcCalls: res.rpcCalls,
      };
    }
  }

  const fallback = await rpc<{ value?: { amount?: string; decimals?: number } }>(
    "getTokenSupply",
    mint,
    { commitment: "confirmed" },
  );
  const amount = fallback?.value?.amount;
  const decimals = fallback?.value?.decimals;
  if (typeof amount !== "string" || typeof decimals !== "number") {
    throw new RpcError("Invalid getTokenSupply response");
  }

  return {
    value: { amount, decimals },
    source: "rpc-fallback",
    rpcCalls: 1,
  };
}

/** The chain changes what room costs, though not often: after this long it is asked for again. */
const RENT_MS = 60_000;
const rents = new Map<number, { at: number; least: Promise<number> }>();

/** What an account of `size` bytes has to hold to stay, in lamports, as our RPC reads it from the chain. */
export function bloodGetMinRentExemption(size: number): Promise<number> {
  const had = rents.get(size);
  if (had && Date.now() - had.at < RENT_MS) return had.least;
  const least = rpc<unknown>("getMinimumBalanceForRentExemption", size).then((value) => {
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) throw new RpcError("Invalid getMinimumBalanceForRentExemption response");
    return value;
  });
  const entry = { at: Date.now(), least };
  rents.set(size, entry);
  least.catch(() => {
    if (rents.get(size) === entry) rents.delete(size);
  });
  return least;
}

/** Fetches the latest Solana blockhash through Blood RPC (Blood Node /blockhash first at 0 RPC). */
export async function bloodGetLatestBlockhash(): Promise<BloodBlockhashResult> {
  const res = await callBloodRpc<{
    context?: { slot?: number };
    value?: { blockhash?: string; lastValidBlockHeight?: number };
  }>("getLatestBlockhash", [{ commitment: "confirmed" }]);

  const blockhash = res.value?.value?.blockhash;
  if (typeof blockhash !== "string" || blockhash.length === 0) {
    throw new RpcError("Invalid getLatestBlockhash response");
  }

  return {
    blockhash,
    source: res.source,
    rpcCalls: res.rpcCalls,
  };
}
