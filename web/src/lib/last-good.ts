import "server-only";

// Whoever asks for a price while nobody can read it gets the last one that was good. The slippage protects a swap at it.

/** So long an answer stands in for the next one. */
const STANDS_MS = 60_000;
const MOST = 1_000;

/**
 * Remembers the last good answer to every question of a route. `good` says which ones are worth it: that there is nothing may
 * change any moment, so nobody should hear it again from here. What no money hangs on may stand in for longer.
 */
export function lastGood<T>(good: (answer: T) => boolean, stands = STANDS_MS) {
  const kept = new Map<string, { until: number; answer: T }>();
  return async (question: string, read: () => Promise<T>): Promise<T> => {
    try {
      const answer = await read();
      kept.delete(question);
      if (good(answer)) {
        if (kept.size >= MOST) kept.delete(kept.keys().next().value!);
        kept.set(question, { until: Date.now() + stands, answer });
      }
      return answer;
    } catch (error) {
      const last = kept.get(question);
      if (last && last.until > Date.now()) return last.answer;
      throw error;
    }
  };
}
