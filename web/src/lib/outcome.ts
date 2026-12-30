// How a transaction ended. Two of ours know that: the state writes down what the validators recorded, and the engine has run
// the transaction itself. Whoever else speaks of it has only seen it in a block, and what is in a block may have failed.

export interface Outcome {
  slot: number;
  /** What went wrong, in the chain's own words. Null if nothing did. */
  err: unknown;
  by: "blood-state" | "blood-svm";
}

const fields = (x: unknown) => (typeof x === "object" && x !== null ? x : {}) as Record<string, unknown>;

/** The block that a page says a transaction is in, whatever has come of it there. */
export function slotIn(page: unknown): number | undefined {
  const { slot } = fields(page);
  return typeof slot === "number" && Number.isSafeInteger(slot) && slot > 0 ? slot : undefined;
}

/** What the state has written down: its page about a transaction, or one of its `statuses`. Null while the result is on its way. */
export function recorded(page: unknown): Outcome | null {
  const [{ execVerified, status, err = null }, slot] = [fields(page), slotIn(page)];
  if (execVerified !== true || slot === undefined || (status !== "ok" && status !== "failed")) return null;
  return { slot, err: status === "ok" ? err : (err ?? "Unknown"), by: "blood-state" };
}

/**
 * What came of it when our engine ran it, from its page about a transaction. One without units it has only heard of, and one
 * that it is not `sure` of it has run with accounts that it had to guess.
 */
export function ran(page: unknown): Outcome | null {
  const { tx } = fields(page);
  const [{ ok, units, sure, err = null }, slot] = [fields(tx), slotIn(tx)];
  if (typeof ok !== "boolean" || typeof units !== "number" || units <= 0 || sure === false || slot === undefined) return null;
  return { slot, err: ok ? err : (err ?? "Unknown"), by: "blood-svm" };
}
