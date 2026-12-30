import { ask, Said } from "./ask.ts";

// What becomes of a transaction once it is signed. Our node takes it straight to whoever leads and looks for it in the
// blocks. If it does not turn up there in time, an RPC server sends it as well: the same signature lands only once.
// Whether it went through is the word of our engine, which runs the blocks, or of the validators' own snapshots, which our
// state server reads: that takes up to a minute and a half. To be in a block is neither: it may have failed there.

/** What our node knows about a transaction. */
export interface Sent {
  /** How many leaders have all of it. */
  leaders: number;
  /** The block our node read it in, and how long after it was handed in. */
  slot?: number;
  ms?: number;
  /** Its blockhash ran out: no leader takes it any more. */
  over: boolean;
}

/** What this site's server says about it. "unknown" is in a block, and nobody can say yet how it ended there. */
export interface Look {
  status: "pending" | "done" | "failed" | "unknown";
  error?: string;
  /** The block it is in. */
  slot?: number;
  node: Sent | null;
}

/** Who sent it, and what the RPC server has against it, if it would not. */
export interface Given {
  signature: string;
  by: "node" | "rpc" | "jito";
  doubt?: string;
  bundleId?: string;
  dryRunPassed?: boolean;
}

/** How far it is. `helped` means that an RPC server sent it, alone or as well. */
export interface Journey extends Omit<Sent, "over"> {
  signature: string;
  helped: boolean;
  doubt?: string;
  /** True when routed privately through Jito MEV Shield without public mempool exposure. */
  jito?: boolean;
  /** Jito Block Engine bundle identifier when available. */
  bundleId?: string;
  /** True when the 0-RPC local pre-flight dry-run simulation passed before submission. */
  dryRunPassed?: boolean;
}

/** Our node reads it within a second if the leader took it. After this long the RPC server is asked to send it, too. */
export const HELP_MS = 4_000;
/** A blockhash is good for 150 blocks, which is less than this. */
export const PATIENCE_MS = 60_000;
const STEP_MS = 400;
/** Who has the block and no word after a while asks less often. */
const [CALM_MS, CALM_STEP_MS] = [10_000, 1_500];

const count = (x: unknown) => (typeof x === "number" && Number.isSafeInteger(x) && x >= 0 ? x : undefined);

/** Reads our node's page about a transaction. Null if this is none. */
export function readSent(body: unknown): Sent | null {
  const { leaders, state, slot, ms } = (body ?? {}) as Record<string, unknown>;
  const [had, at, after] = [count(leaders), count(slot), count(ms)];
  if (had === undefined) return null;
  if (state === "read") return at === undefined || after === undefined ? null : { leaders: had, slot: at, ms: after, over: false };
  return state === "waiting" || state === "over" ? { leaders: had, over: state === "over" } : null;
}

export interface Hands {
  /** Hands the transaction in, or asks for the RPC server's help if that is not the first time. */
  give(again: boolean): Promise<Given>;
  look(signature: string): Promise<Look>;
  tell(journey: Journey): void;
  /** Optional real-time watcher (e.g. Blood Node WebSocket `signatureSubscribe`). Returns an unsubscribe cleanup. */
  watch?: (signature: string, onLanded: (slot: number) => void) => () => void;
}

/** Thrown when time is up and nobody can say how a transaction ended. That is no failure: it may have gone through. */
export class Untold extends Error {
  journey: Journey;
  constructor(journey: Journey) {
    super("Nobody knows how it ended.");
    this.journey = journey;
  }
}

/** Asks this site's server how far a transaction is. */
export const lookAt = (signature: string) => ask<Look>(`/api/tx/${signature}`, { cache: "no-store" });

/**
 * Hands a signed transaction in and follows it until it went through. Throws a sentence if it failed, and `Untold` if
 * nobody can say so by the time that no leader takes it any more.
 */
export async function follow({ give, look, tell, watch }: Hands): Promise<Journey> {
  const { signature, by, doubt, bundleId, dryRunPassed } = await give(false);
  const start = Date.now();
  let journey: Journey = {
    signature,
    helped: by === "rpc",
    leaders: 0,
    doubt,
    jito: by === "jito",
    bundleId,
    dryRunPassed,
  };
  let asked = journey.helped;
  const live: {
    finished: boolean;
    landed: { slot: number; ms: number } | null;
    woke: boolean;
    wake: (() => void) | null;
  } = {
    finished: false,
    landed: null,
    woke: false,
    wake: null,
  };

  const waitStep = () => {
    const step = journey.slot !== undefined && Date.now() - start > CALM_MS ? CALM_STEP_MS : STEP_MS;
    if (live.woke) {
      live.woke = false;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      const done = () => {
        if (live.wake !== done) return;
        live.wake = null;
        clearTimeout(timer);
        live.woke = false;
        resolve();
      };
      const timer = setTimeout(done, step);
      live.wake = done;
    });
  };

  let unwatch: (() => void) | undefined;
  tell(journey);

  if (watch) {
    try {
      unwatch = watch(signature, (slot) => {
        if (live.finished || typeof slot !== "number" || !Number.isSafeInteger(slot) || slot <= 0) return;
        const ms = journey.ms ?? Math.max(0, Date.now() - start);
        live.landed = { slot, ms };
        journey = { ...journey, slot, ms };
        tell(journey);
        live.woke = true;
        live.wake?.();
      });
    } catch {
      unwatch = undefined;
    }
  }

  try {
    for (; Date.now() - start < PATIENCE_MS; await waitStep()) {
      live.woke = false;
      const seen = await look(signature).catch(() => null);
      if (seen) {
        const { status, error, slot, node } = seen;
        const landed = live.landed;
        journey = {
          ...journey,
          leaders: node?.leaders ?? journey.leaders,
          slot: node?.slot ?? slot ?? landed?.slot,
          ms: node?.ms ?? (landed ? (journey.ms ?? landed.ms) : undefined),
        };
        if (status === "done") return journey;
        if (status === "failed") throw new Said(error);
        tell(journey);
        if (node?.over && journey.slot === undefined) break;
      }
      if (asked || journey.slot !== undefined || Date.now() - start < HELP_MS) continue;
      const help = await give(true).catch(() => null);
      if (!help) continue;
      asked = true;
      const isJito = journey.jito === true || help.by === "jito";
      journey = {
        ...journey,
        helped: isJito ? false : help.by === "rpc",
        jito: isJito,
        bundleId: help.bundleId ?? journey.bundleId,
        dryRunPassed: help.dryRunPassed ?? journey.dryRunPassed,
        doubt: help.doubt,
      };
      tell(journey);
    }
  } finally {
    live.finished = true;
    live.wake?.();
    try {
      unwatch?.();
    } catch {
      // Ignore watcher cleanup errors.
    }
  }
  throw new Untold(journey);
}

/** How far a transaction is, in plain words. Our node gets no credit for what an RPC server sent. */
export function inWords({ helped, leaders, slot, ms, doubt, jito }: Journey, at: "sending" | "done" | "unknown"): string {
  const block = slot?.toLocaleString("en-US");
  const but = doubt?.replace(/ Try again.*$/, "");
  if (at === "unknown") return block ? `It is in block ${block}, but nobody can say yet whether it went through.` : `${but ? `${but} ` : ""}Nobody has seen it in a block.`;
  if (!block && but) return `It may not go through. ${but}`;
  const timing = ms === undefined ? "" : `, ${(ms / 1_000).toFixed(1)} s after it was sent`;
  const where = block ? `In block ${block}${timing}.${at === "sending" ? " Waiting for the result." : ""}` : "";
  if (jito) return where ? `Landed privately via Jito MEV Shield. ${where}` : "Submitted privately via Jito MEV Shield, waiting for bundle inclusion.";
  if (helped) return `${leaders ? "Our node and an RPC server both sent it." : "An RPC server sent it this time."} ${where}`.trim();
  if (leaders) return `Our node sent it straight to ${leaders === 1 ? "the leader" : `${leaders} leaders`}. ${where}`.trim();
  return where || "Our node has it and waits for the next leader.";
}
