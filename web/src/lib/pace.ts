import "server-only";

// Keeps one visitor from using up what is there for all. Every instance of the server counts for itself, so this slows
// down a script and is no wall.

const MINUTE = 60_000;
const VISITORS_MAX = 10_000;
const seen = new Map<string, { count: number; since: number }>();

/** Whether this visitor asked for `what` more than `most` times within a minute. The address is the one Vercel saw. */
export function isTooMuch(request: Request, what: string, most: number): boolean {
  const who = `${what} ${request.headers.get("x-real-ip") ?? ""}`;
  const now = Date.now();
  if (seen.size > VISITORS_MAX) seen.clear();
  const one = seen.get(who);
  if (!one || now - one.since > MINUTE) {
    seen.set(who, { count: 1, since: now });
    return false;
  }
  return ++one.count > most;
}
