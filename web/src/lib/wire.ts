"use client";

// One question for all that a page asks again and again. Whatever is due at about the same time leaves together, and what may be a little old
// waits for the next question, as long as there are any. A page that nobody looks at asks for nothing.

/** What our server has said at one address, like a `Response`. Everybody who has asked for it gets the same one. */
export type Answer = { ok: boolean; status: number; json: () => Promise<unknown> };
type Waiting = { path: string; until: number; tries: number; tell: (answer: Answer | Promise<Answer>) => void; fail: (error: unknown) => void };

/** So long the first one waits for others. */
const GATHERS_MS = 12;
/** If a question has left in the last seconds, there will be another one soon. */
const NEAR_MS = 3_500;
const TIMEOUT_MS = 8_000;
/** So much goes into one question, and its address has that many letters at most. */
export const [MOST, LONGEST] = [12, 6_000];
/** What the server says it does not have at hand yet comes with one of the next answers. After so many it is asked for by itself. */
const TRIES = 5;

/** All that has no answer yet, and what of it has not been sent. */
const open = new Map<string, Promise<Answer>>();
const waiting = new Map<string, Waiting>();
let timer: ReturnType<typeof setTimeout> | undefined;
let left = -Infinity;
let listening = false;

function answerOf(response: Response): Answer {
  let body: Promise<unknown> | undefined;
  return { ok: response.ok, status: response.status, json: () => (body ??= response.json()) };
}

/** By its own address, where the CDN may have an answer for everybody. */
const alone = (path: string) => fetch(path, { signal: AbortSignal.timeout(TIMEOUT_MS) }).then(answerOf);

/**
 * What our server says at this address, which begins with "/api/". The first question goes out at once and by itself. Who asks again says how
 * many milliseconds that can wait for others, and gets an answer that no cache has kept.
 */
export function wire(path: string, patience?: number): Promise<Answer> {
  if (!listening) globalThis.document?.addEventListener("visibilitychange", plan);
  listening = true;
  const now = performance.now();
  const until = now + (patience && now - left < NEAR_MS ? patience : GATHERS_MS);
  const one = waiting.get(path);
  if (one) one.until = Math.min(one.until, until);
  let answer = open.get(path);
  if (!answer) {
    answer = patience === undefined ? alone(path) : new Promise<Answer>((tell, fail) => waiting.set(path, { path, until, tries: 0, tell, fail }));
    const over = () => void open.delete(path);
    open.set(path, answer);
    answer.then(over, over);
  }
  plan();
  return answer;
}

function plan() {
  clearTimeout(timer);
  if (!waiting.size || globalThis.document?.hidden) return;
  timer = setTimeout(leave, Math.max(Math.min(...[...waiting.values()].map(({ until }) => until)) - performance.now(), 0));
}

/** An address inside another one, with the signs that may stand there as they are. */
const inside = (path: string) => `q=${encodeURIComponent(path.slice("/api/".length)).replace(/%(?:2F|2C|3F|3D)/g, decodeURIComponent)}`;

function leave() {
  // In one order, so that everybody who wants to know the same asks at the same address.
  const all = [...waiting.values()].sort((a, b) => (a.path < b.path ? -1 : 1));
  waiting.clear();
  left = performance.now();
  for (let from = 0; from < all.length; ) {
    let [to, letters] = [from, 0];
    while (to < all.length && to - from < MOST && (to === from || letters + inside(all[to].path).length < LONGEST)) letters += inside(all[to++].path).length + 1;
    void send(all.slice(from, to));
    from = to;
  }
}

async function send(all: Waiting[]) {
  try {
    const response = await fetch(`/api/now?${all.map(({ path }) => inside(path)).join("&")}`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!response.ok) return all.forEach((one) => one.tell({ ok: false, status: response.status, json: async () => null }));
    const said = (await response.json()) as [status: number, body: unknown][];
    if (said.length !== all.length) throw new Error("Not everything was answered");
    all.forEach((one, i) => {
      const [status, body] = said[i];
      if (status !== 202) one.tell({ ok: status === 200, status, json: async () => body });
      else if (one.tries + 1 === TRIES) one.tell(alone(one.path));
      else waiting.set(one.path, { ...one, tries: one.tries + 1, until: performance.now() + NEAR_MS });
    });
    plan();
  } catch (error) {
    for (const { fail } of all) fail(error);
  }
}
