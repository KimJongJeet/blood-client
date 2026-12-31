// What our engine says while it runs every block of the chain once more (`GET /replay/state` on our server), and the chain's own bank hash beside it.
// It counts a block only if both hashes are the same, and after a block that differs it begins anew. Nothing here needs a browser, so the tests can run it.

import { list, number, record, whole } from "./market-read.ts";

/** A block that was run once more: our bank hash, the one that the chain has, and how many milliseconds it took if somebody says so. */
export type Rerun = [slot: number, ours: string, chains: string, ms: number | null];

export type Run = {
  slot: number;
  /** Blocks one after the other with the chain's bank hash, up to now. */
  inARow: number;
  /** The longest run there ever was, if the server knows it. */
  longest: number | null;
  meanMs: number | null;
  mostMs: number | null;
  /** Accounts in memory, and the bytes that they and the rest take. */
  accounts: number | null;
  bytes: number | null;
  /** Snapshots of other nodes that had the same bank hash at their slot. */
  layers: number | null;
  /** The last blocks, oldest first. */
  last: Rerun[];
};

const HASH = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
/** So many blocks go to a browser. */
export const SHOWN = 24;
/** Both sides of so many blocks are remembered until they meet. */
const KEPT = 200;

const hash = (v: unknown): string | null => (typeof v === "string" && HASH.test(v) ? v : null);

/** What the server says, or null if that is no count of blocks. */
export function readRun(raw: unknown): (Run & { ours: string | null }) | null {
  const said = record(raw);
  const [slot, inARow] = [whole(said.slot), whole(said.inARow)];
  if (!slot || inARow === null) return null;
  const last = list(said.last).flatMap((row): Rerun[] => {
    const [at, ours, chains, ms] = list(row);
    const [block, one, other] = [whole(at), hash(ours), hash(chains)];
    return block && one && other ? [[block, one, other, number(ms, 0, 60_000)]] : [];
  });
  return {
    slot,
    inARow,
    longest: whole(said.longest),
    // Before the first block there is nothing to take the middle of.
    meanMs: inARow ? number(said.meanMs, 0, 60_000) : null,
    mostMs: inARow ? number(said.mostMs, 0, 60_000) : null,
    accounts: whole(said.accounts) || null,
    bytes: whole(said.memoryBytes) || null,
    layers: whole(said.layersChecked),
    last: last.sort(([a], [b]) => a - b).slice(-SHOWN),
    ours: hash(said.bankHash),
  };
}

/** The bank hashes that our node has read out of the blocks themselves: of its newest one, and of the one on its table. */
export function readChain(raw: unknown): [slot: number, chains: string][] {
  const live = record(raw);
  const table = record(live.block);
  const newest = list(list(live.blocks).at(-1));
  return ([[newest[0], live.bankHash], [table.slot, table.bankHash]] as const).flatMap(([at, said]): [number, string][] => {
    const [slot, chains] = [whole(at), hash(said)];
    return slot && chains ? [[slot, chains]] : [];
  });
}

/** Brings the two sides of a block together while the server does not do it: ours comes from the engine, the chain's from the node, and hardly ever at once. */
export class Pairs {
  private readonly ours = new Map<number, string>();
  private readonly chain = new Map<number, string>();
  private met: Rerun[] = [];

  /** The blocks of which both are known, oldest first. A block outside of the run that is going on is none of them. */
  meet(run: Pick<Run, "slot" | "inARow"> & { ours: string | null }, chains: [slot: number, chains: string][]): Rerun[] {
    if (run.ours) this.keep(this.ours, run.slot, run.ours);
    for (const [slot, one] of chains) this.keep(this.chain, slot, one);
    for (const [slot, ours] of this.ours) {
      const chain = this.chain.get(slot);
      if (chain && !this.met.some(([had]) => had === slot)) this.met.push([slot, ours, chain, null]);
    }
    // Slots without a block make the way to the first one longer, never shorter.
    this.met = this.met.filter(([slot, ours, chain]) => ours === chain && slot <= run.slot && run.inARow > 0).sort(([a], [b]) => a - b).slice(-SHOWN);
    return [...this.met];
  }

  /** After a break everything begins anew. */
  forget() {
    this.met = [];
    this.ours.clear();
  }

  private keep(side: Map<number, string>, slot: number, one: string) {
    side.set(slot, one);
    if (side.size > KEPT) side.delete(side.keys().next().value!);
  }
}
