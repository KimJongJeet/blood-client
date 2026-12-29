import "server-only";
import { PublicKey } from "@solana/web3.js";
import { type Pool, POOL_LEN, PROGRAM, readPool } from "./amm";
import { bloodGetAccountInfo, bloodGetMultipleAccounts } from "./blood-chain";
import { bytesOf, rpc } from "./rpc";
import type { PoolSide, PoolView, Token } from "./token";
import { facts } from "./token-facts";

// Every pool of the AMM, read from the chain.
// Pool pubkeys are discovered via a zero-byte `getProgramAccounts` slice once every `DISCOVER_MS`,
// while live pool reserves are refreshed every `LIST_MS` through `bloodGetMultipleAccounts` (0 RPC).

/** Live pool reserves refresh cadence via Blood State NVMe. */
const LIST_MS = 10_000;
/** Program pool pubkey discovery cadence via zero-byte `getProgramAccounts`. */
const DISCOVER_MS = 5 * 60_000;
const PROGRAM_ID = PROGRAM.toBase58();

let discovered: { at: number; addresses: Promise<string[]> } | null = null;
let lastKnownAddresses: string[] | null = null;
let list: { at: number; pools: Promise<Pool[]> } | null = null;

async function discoverAddresses(): Promise<string[]> {
  const now = Date.now();
  if (!discovered || now - discovered.at > DISCOVER_MS) {
    const pending = rpc<{ pubkey: string }[]>("getProgramAccounts", PROGRAM_ID, {
      encoding: "base64",
      commitment: "confirmed",
      filters: [{ dataSize: POOL_LEN }],
      dataSlice: { offset: 0, length: 0 },
    })
      .then((found) => {
        const addresses = found.map(({ pubkey }) => pubkey);
        lastKnownAddresses = addresses;
        return addresses;
      })
      .catch((error) => {
        if (discovered?.addresses === pending) discovered = null;
        if (lastKnownAddresses !== null) return lastKnownAddresses;
        throw error;
      });
    discovered = { at: now, addresses: pending };
  }
  return discovered.addresses;
}

async function readAll(): Promise<Pool[]> {
  const addresses = await discoverAddresses();
  if (addresses.length === 0) return [];
  const { value } = await bloodGetMultipleAccounts(addresses);
  return addresses.flatMap((pubkey, i) => {
    const account = value[i];
    if (!account || account.owner !== PROGRAM_ID) return [];
    return readPool(new PublicKey(pubkey), bytesOf(account)) ?? [];
  });
}

async function views(pools: Pool[]): Promise<PoolView[]> {
  if (pools.length === 0) return [];
  const tokens = await facts([...new Set(pools.flatMap(({ a, b }) => [a.mint.toBase58(), b.mint.toBase58()]))]);
  return pools.flatMap(({ address, fee, a, b, sharesMint, shares }) => {
    const side = (one: Pool["a"]): PoolSide | null => {
      const token: Token | undefined = tokens.get(one.mint.toBase58());
      return token ? { ...token, vault: one.vault.toBase58(), has: one.has.toString() } : null;
    };
    const [left, right] = [side(a), side(b)];
    if (!left || !right) return [];
    return [{ address: address.toBase58(), fee, a: left, b: right, sharesMint: sharesMint.toBase58(), shares: shares.toString() }];
  });
}

export async function allPools(): Promise<PoolView[]> {
  if (!list || Date.now() - list.at > LIST_MS) {
    const pools = readAll();
    list = { at: Date.now(), pools };
    // A list that could not be read is asked for again at once.
    pools.catch(() => {
      if (list?.pools === pools) list = null;
    });
  }
  return views(await list.pools);
}

export async function onePool(address: string): Promise<PoolView | null> {
  const { value } = await bloodGetAccountInfo(address);
  if (value?.owner !== PROGRAM_ID) return null;
  const pool = readPool(new PublicKey(address), bytesOf(value));
  return pool ? ((await views([pool]))[0] ?? null) : null;
}
