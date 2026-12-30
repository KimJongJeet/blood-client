import "server-only";
import { PublicKey } from "@solana/web3.js";
import { OLD_POOLS } from "./addresses";
import { type Pool, POOL_LEN, PROGRAM, readPool } from "./amm";
import { type BloodAccountInfo, bloodFindAccounts, bloodGetAccountInfo, bloodGetMultipleAccounts } from "./blood-chain";
import { bytesOf, RpcError } from "./rpc";
import type { PoolSide, PoolView } from "./token";
import { facts } from "./token-facts";

// Every pool of the AMM, read from the chain. Nobody can close a pool, so one that was seen once stays on the list, and while
// it cannot be read it keeps what it had.

/** What is in the pools is read again after this long, and which pools there are after that long. */
const [READ_MS, FIND_MS] = [10_000, 5 * 60_000];
/** So long nobody asks again for what could not be found. */
const FAILED_MS = 3_000;
const PROGRAM_ID = PROGRAM.toBase58();

let found: { until: number; addresses: Promise<string[]> } | null = null;
let list: { until: number; pools: Promise<PoolView[]> } | null = null;
/** Every pool that was read here, as it was then. */
const seen = new Map<string, PoolView>();

/** The pools that nobody here has seen yet. While nobody can look for them, those that are known are shown. */
function findPools(): Promise<string[]> {
  if (!found || found.until < Date.now()) {
    const addresses = bloodFindAccounts(PROGRAM_ID, POOL_LEN).then((all) => all.map(({ address }) => address));
    const asked = { until: Date.now() + FIND_MS, addresses: addresses.catch(() => []) };
    found = asked;
    addresses.catch(() => (asked.until = Date.now() + FAILED_MS));
  }
  return found.addresses;
}

const poolOf = (address: string, account: BloodAccountInfo | null | undefined): Pool | null =>
  account?.owner === PROGRAM_ID ? readPool(new PublicKey(address), bytesOf(account)) : null;

/** The pools with the names and prices of their tokens. One whose tokens cannot be read is left out. */
async function views(pools: { pool: Pool; old: boolean }[]): Promise<PoolView[]> {
  if (!pools.length) return [];
  const tokens = await facts([...new Set(pools.flatMap(({ pool: { a, b } }) => [a.mint.toBase58(), b.mint.toBase58()]))]);
  return pools.flatMap(({ pool: { address, fee, a, b, sharesMint, shares }, old }): PoolView[] => {
    const side = (one: Pool["a"]): PoolSide | null => {
      const token = tokens.get(one.mint.toBase58());
      return token ? { ...token, vault: one.vault.toBase58(), has: one.has.toString() } : null;
    };
    const [left, right] = [side(a), side(b)];
    if (!left || !right) return [];
    return [{ address: address.toBase58(), fee, a: left, b: right, sharesMint: sharesMint.toBase58(), shares: shares.toString(), ...(old && { old }) }];
  });
}

async function readAll(): Promise<PoolView[]> {
  const all = [...new Set([...OLD_POOLS, ...(await findPools()), ...seen.keys()])];
  const { value, standings } = await bloodGetMultipleAccounts(all);
  const now = new Set<string>();
  for (const view of await views(all.flatMap((address, i) => {
    const pool = poolOf(address, value[i]);
    return pool ? [{ pool, old: standings[i] !== "now" }] : [];
  })).catch(() => [])) {
    seen.set(view.address, view);
    now.add(view.address);
  }
  const shown = all.flatMap((address): PoolView[] => {
    const view = seen.get(address);
    return view ? [now.has(address) ? view : { ...view, old: true }] : [];
  });
  if (!shown.length) throw new RpcError("The pools cannot be read right now");
  return shown;
}

/** Every pool there is. Throws if none of them can be read right now: that is not the same as none. */
export function allPools(): Promise<PoolView[]> {
  if (!list || list.until < Date.now()) {
    const asked = { until: Date.now() + READ_MS, pools: readAll() };
    list = asked;
    asked.pools.catch(() => (asked.until = Date.now() + FAILED_MS));
  }
  return list.pools;
}

/** The pool at an address, or null if there is none. */
export async function onePool(address: string): Promise<PoolView | null> {
  const { value, standing } = await bloodGetAccountInfo(address);
  const pool = poolOf(address, value);
  if (!pool) return null;
  const [view] = await views([{ pool, old: standing !== "now" }]);
  if (!view) throw new RpcError("The tokens of this pool cannot be read right now");
  seen.set(address, view);
  return view;
}
