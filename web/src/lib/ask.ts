/** A sentence for the visitor. Anything else that is thrown is a fault of the page and is not shown word for word. */
export class Said extends Error {}

/** Said while nobody can answer. Another try may bring one, and until then what was known before may stay. */
export class Unsaid extends Said {
  /** Whether the server said no to the question before it looked at it: there were too many. */
  turnedAway: boolean;
  constructor(message: string, turnedAway = false) {
    super(message);
    this.turnedAway = turnedAway;
  }
}

/** Asks for JSON. */
export async function ask<T>(url: string, init?: RequestInit): Promise<T> {
  let answer: Response;
  try {
    answer = await fetch(url, { signal: AbortSignal.timeout(12_000), ...init });
  } catch (error) {
    if (init?.signal?.aborted) throw error;
    throw new Unsaid("There is no connection right now.");
  }
  const body = (await answer.json().catch(() => null)) as (T & { error?: string }) | null;
  if (!answer.ok || !body) {
    const words = body?.error ?? "There is no answer right now.";
    throw body && answer.status < 500 && answer.status !== 429 ? new Said(words) : new Unsaid(words, answer.status === 429);
  }
  return body;
}

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
