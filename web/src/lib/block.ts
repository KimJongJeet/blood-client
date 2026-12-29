import type { Badge, Block, Past } from "./feed-types";

/** Shreds that share one signature. */
export const SET = 32;
/** Slots that one leader has in a row. */
export const TURN = 4;

/** How many bits of a 32-bit number are set. */
function bits(n: number): number {
  let found = 0;
  for (let rest = n >>> 0; rest; rest = (rest & (rest - 1)) >>> 0) found++;
  return found;
}

/** The figures of the block on the table. */
export function tally(block: Block | null) {
  const sets = block?.have.length ?? 0;
  const shreds = block?.have.reduce((sum, row) => sum + bits(row), 0) ?? 0;
  return { sets, shreds, all: sets * SET, signatures: block?.signatures ?? 0, checked: block?.checked ?? 0, sealed: block?.sealed ?? 0, entries: block?.loads.length ?? 0 };
}

const total = (rows: Past[], at: 0 | 4 | 5 | 6) => rows.reduce((sum, row) => sum + row[at], 0);

/** What the chain does in a second, and how many seconds it takes from a block's making to its last check. */
export function pace(past: Past[]) {
  const last = past.slice(-32);
  if (last.length < 8) return null;
  // The first one only starts the clock.
  const seconds = Math.max(last.at(-1)![6] - last[0][6], 1) / 1000;
  const late = last.map((row) => row[7]).sort((a, b) => a - b);
  return { transactions: total(last.slice(1), 4) / seconds, signatures: total(last.slice(1), 5) / seconds, late: late[late.length >> 1] / 1000 };
}

/** A slot without a block of ours: its leader made none, which the next block says by naming an older one as its
 *  parent, or we did not read it. Undefined as long as nothing came after it. */
export type Gap = "empty" | "unread";

export function gap(past: Past[], slot: number): Gap | undefined {
  const next = past.find((row) => row[0] > slot);
  return next && (next[8] < slot ? "empty" : "unread");
}

/** The four slots of one leader. */
export type Turn = { first: number; leader: Badge | null; slots: (Past | Gap)[]; transactions: number; signatures: number };

/** The turns that are over, oldest first. */
export function turns(past: Past[]): Turn[] {
  if (!past.length) return [];
  const rows = new Map(past.map((row) => [row[0], row]));
  const found: Turn[] = [];
  const end = Math.floor(past.at(-1)![0] / TURN) * TURN;
  for (let first = Math.ceil(past[0][0] / TURN) * TURN; first < end; first += TURN) {
    const slots = Array.from({ length: TURN }, (_, i) => rows.get(first + i) ?? gap(past, first + i)!);
    const made = slots.filter((slot) => typeof slot !== "string");
    found.push({ first, leader: made[0]?.[2] ?? null, slots, transactions: total(made, 4), signatures: total(made, 5) });
  }
  return found;
}

/** Link to Blood Client's own zero-RPC-first explorer for a block, address, or transaction. */
export const elsewhere = (kind: "block" | "address" | "tx", name: string | number) => `/explorer/${kind}/${name}`;

/** External Solana Foundation explorer fallback URL for cross-checking inside Blood Explorer. */
export const externalExplorer = (kind: "block" | "address" | "tx", name: string | number) =>
  `https://explorer.solana.com/${kind}/${name}`;
