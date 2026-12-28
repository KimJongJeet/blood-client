import type { VersionedTransaction } from "@solana/web3.js";

// Jupiter measures a swap and allows it little more than that. A wallet puts checks of its own in front of it (Phantom
// one for the wallet and one for every token account, up to 11,000 units each), and with no room for them it would fail.

const ROOM = 200_000;
const UNITS_MAX = 1_400_000;
/** The most a swap may pay for its place in the queue, in lamports: the same as what Jupiter is told. */
export const TIP_MAX = 1_000_000;

const BUDGET = "ComputeBudget111111111111111111111111111111";
const [LIMIT, PRICE] = [2, 3];

/** Gives a transaction that nobody has signed yet the room for a wallet's checks. Its tip stays under the most. */
export function makeRoom({ message, signatures }: VersionedTransaction) {
  if (signatures.length !== 1) return;
  const { staticAccountKeys: keys, compiledInstructions: steps } = message;
  const find = (tag: number) => steps.find(({ programIdIndex: i, data }) => data[0] === tag && keys[i]?.toBase58() === BUDGET)?.data;
  const view = (data: Uint8Array) => new DataView(data.buffer, data.byteOffset, data.byteLength);
  const [limit, price] = [find(LIMIT), find(PRICE)];
  if (!limit) return;
  const units = Math.min(view(limit).getUint32(1, true) + ROOM, UNITS_MAX);
  view(limit).setUint32(1, units, true);
  if (!price) return;
  // A price is in millionths of a lamport for each unit.
  const most = BigInt(Math.floor((TIP_MAX * 1_000_000) / units));
  if (view(price).getBigUint64(1, true) > most) view(price).setBigUint64(1, most, true);
}
