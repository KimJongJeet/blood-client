// What the node's two JSON pages look like. `node/feed.blood` and `node/feed_blocks.blood` write them.

/** Field name and its bytes in hex. Address bytes arrive as "--". */
export type Field = [name: string, hex: string];

/** A node: its number in the node list, its key, and its client. */
export type Badge = [id: number, name: string, client: number];

/** The block on the table: one that is done. Another one takes its place every few seconds. */
export type Block = {
  slot: number;
  parent: number;
  phase: "passed" | "refused";
  /** One number for every set of thirty-two shreds, a bit for every shred that is in. */
  have: number[];
  /** Transactions in every entry. */
  loads: number[];
  transactions: number;
  signatures: number;
  /** Transaction signatures checked, and sets whose signature is the leader's. */
  checked: number;
  sealed: number;
  /** When its leader made it, and how many milliseconds later we were done with it. */
  made: number;
  late: number;
  id: string;
  leader: Badge | null;
  /** The slot of the block that names this one as its parent, and who made it. */
  heir?: number;
  next: Badge | null;
  flaw?: string;
};

/** A block that passed. `parent` is the slot of the one it is built on. */
export type Past = [slot: number, id: string, leader: Badge, shreds: number, transactions: number, signatures: number, made: number, late: number, parent: number];

export type Live = {
  me: string;
  at: number;
  up: number;
  nodes: number;
  slot: number;
  packets: number;
  bytes: number;
  sent: number;
  records: number;
  verified: number;
  rejected: number;
  pongs: number;
  answering: number;
  rtt: number;
  /** Packets in each of the last sixty seconds. */
  rate: number[];
  /** Pongs of the last second: node id and round trip in milliseconds. */
  beats: [id: number, rtt: number][];
  clients: [client: number, name: string, count: number][];
  versions: [version: string, count: number][];
  sample: { node: string; fields: Field[] } | null;
  block: Block | null;
  /** The blocks on their way, oldest first. What is not known yet is 0. */
  lane: [slot: number, shreds: number, all: number, checked: number, signatures: number][];
  /** Since the node started: blocks that passed, that did not, that we left out, and slots without a block. */
  passed: number;
  refused: number;
  missed: number;
  skipped: number;
  /** Questions for shreds put and answered, and the nodes near enough to put them to. */
  asked: number;
  answered: number;
  helpers: number;
  /** The blocks that passed one after the other up to now: the first of them, and how many. */
  run: [from: number, length: number];
  /** The last that passed, oldest first. */
  blocks: Past[];
};

/** A round trip of 0 means the node has not answered yet. */
export type NodeRow = [id: number, name: string, client: number, version: string, rtt: number, follows: 0 | 1];
