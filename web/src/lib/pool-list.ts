import "server-only";
import { PublicKey } from "@solana/web3.js";
import { type Pool, POOL_LEN, PROGRAM, readPool } from "./amm";
import { type Account, bytesOf, rpc } from "./rpc";
import type { PoolSide, PoolView, Token } from "./token";
import { facts } from "./token-facts";

// Every pool of the AMM, read from the chain.

/** Listing every pool costs more than reading some, so a new one is looked for this often. */
const LIST_MS = 10_000;

let list: { at: number; pools: Promise<Pool[]> } | null = null;

async function readAll(): Promise<Pool[]> {
  const found = await rpc<{ pubkey: string; account: Account }[]>("getProgramAccounts", PROGRAM.toBase58(), {
    encoding: "base64",
    commitment: "confirmed",
    filters: [{ dataSize: POOL_LEN }],
  });
  return found.flatMap(({ pubkey, account }) => readPool(new PublicKey(pubkey), bytesOf(account)) ?? []);
}

async function views(pools: Pool[]): Promise<PoolView[]> {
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
    pools.catch(() => (list = null));
  }
  return views(await list.pools);
}

export async function onePool(address: string): Promise<PoolView | null> {
  const { value } = await rpc<{ value: Account | null }>("getAccountInfo", address, { encoding: "base64", commitment: "confirmed" });
  if (value?.owner !== PROGRAM.toBase58()) return null;
  const pool = readPool(new PublicKey(address), bytesOf(value));
  return pool ? ((await views([pool]))[0] ?? null) : null;
}
