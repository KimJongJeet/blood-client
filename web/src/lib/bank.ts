import "server-only";
import { COIN, HEART, LOCKS } from "./addresses";
import type { Bank } from "./bank-types";
import { bloodGetMultipleAccounts } from "./blood-chain";
import { bytesOf } from "./rpc";
import { base58 } from "./base58";

// The heart is the service that collects the coin's creator fees and buys the coin back with them. Its feed is read by
// this site's server, so that browsers never talk to the heart itself.

const HEART_URL = process.env.HEART_URL ?? "http://127.0.0.1:4780";

/** The bank before the coin is launched, and for as long as the heart has never answered. */
const EMPTY: Bank = { coin: null, usd: 0, earned: 0, waiting: 0, spent: 0, bought: 0, held: 0, node: 0, next: { has: 0, needs: 0.5 }, days: [], buys: [], claims: [], at: 0 };

/** What lies in the lock. The last good answer stands in while the chain cannot be asked. */
let locked: Bank["locked"];

async function readLock() {
  if (!LOCKS) return;
  try {
    const { value } = await bloodGetMultipleAccounts([COIN, ...LOCKS.accounts]);
    const [mint, ...accounts] = value;
    if (!mint || accounts.includes(undefined)) return;
    const held = accounts.map((account) => account && bytesOf(account)).filter((data) => data && data.length >= 72 && base58(data.subarray(0, 32)) === COIN);
    const coins = held.reduce((sum, data) => sum + Number(data!.readBigUInt64LE(64)), 0);
    locked = { coins: coins / 1e6, share: coins / Number(bytesOf(mint).readBigUInt64LE(36)), page: LOCKS.page };
  } catch {
    // Nothing leaves a lock from one minute to the next.
  }
}

/** The last good answer, served while the heart restarts. */
let last: string | null = null;
let asked = 0;
let look: Promise<void> | undefined;

async function read() {
  try {
    const [answer] = await Promise.all([fetch(`${HEART_URL}/bank`, { cache: "no-store", signal: AbortSignal.timeout(3000) }), readLock()]);
    if (!answer.ok) return;
    const bank = (await answer.json()) as Bank;
    last = JSON.stringify(bank.coin ? { ...bank, wallet: HEART, locked } : bank);
  } catch {
    // The last good answer stands in.
  }
}

/** Answers a browser. `seconds` is how long the CDN may hand the same answer to everybody. */
export async function passOnBank(seconds: number): Promise<Response> {
  if (Date.now() - asked > seconds * 1000) {
    asked = Date.now();
    look = read();
  }
  await look;
  return new Response(last ?? JSON.stringify(EMPTY), {
    headers: { "content-type": "application/json", "cache-control": `public, max-age=0, s-maxage=${seconds}, stale-while-revalidate=${seconds * 10}` },
  });
}
