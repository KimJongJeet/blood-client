import { existsSync } from "node:fs";
import nodeModule from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { took } from "./clock.ts";

// Runs the routes of the site as they are, with everything behind them, against a node that a test makes up.

type Resolved = { shortCircuit?: boolean; url: string };
type Hooks = {
  resolve: (specifier: string, context: { parentURL?: string }, next: (specifier: string, context?: object) => Resolved) => Resolved;
  load: (url: string, context: object, next: (url: string, context?: object) => object) => object;
};
const { registerHooks } = nodeModule as unknown as { registerHooks: (hooks: Hooks) => void };
const SRC = resolve(dirname(fileURLToPath(import.meta.url)), "../src");
const HOME = pathToFileURL(SRC).href;
/** Every name leads somewhere on the internet, and one that begins with "inside." into the server's own network. */
const DNS = `export const lookup = async (name) => [{ address: name.startsWith("inside.") ? "10.0.0.7" : "1.1.1.1", family: 4 }];`;
/** What the server does after its answer is done here at once. */
const NEXT = "export const after = (work) => void Promise.resolve().then(work);";
/** Whoever opens a page here says nothing about himself. */
const HEADERS = "export const headers = async () => new Headers();";
/** Nobody has opened a page here, so its address says nothing and leads nowhere. */
const ADDRESS = "export const useSearchParams = () => new URLSearchParams(); export const useRouter = () => ({ prefetch: () => undefined });";
/** What all servers of a site have in common, and what is still there after a publication. An answer that is too old is given once more while
 *  somebody asks again, and stays if that fails. */
const CACHE = `export const unstable_cache = (ask, parts, { revalidate }) => async (...args) => {
  const [all, key] = [globalThis.inCommon, JSON.stringify([String(ask), parts, args])];
  const had = all.get(key);
  const renew = async () => {
    const one = { at: Date.now(), said: JSON.stringify(await ask(...args)) };
    all.set(key, one);
    return JSON.parse(one.said);
  };
  if (!had) return renew();
  if (Date.now() - had.at > revalidate * 1_000) renew().catch(() => undefined);
  return JSON.parse(had.said);
};`;
const VIRTUAL = new Map([["virtual:server-only", "export {};"], ["virtual:dns", DNS], ["virtual:next", NEXT], ["virtual:cache", CACHE], ["virtual:headers", HEADERS], ["virtual:address", ADDRESS]]);

registerHooks({
  resolve(specifier, context, next) {
    const parent = context.parentURL ?? "";
    if (specifier === "server-only") return { shortCircuit: true, url: "virtual:server-only" };
    if (specifier === "next/server" && parent.startsWith(HOME)) return { shortCircuit: true, url: "virtual:next" };
    if (specifier === "next/cache" && parent.startsWith(HOME)) return { shortCircuit: true, url: "virtual:cache" };
    if (specifier === "next/headers" && parent.startsWith(HOME)) return { shortCircuit: true, url: "virtual:headers" };
    if (specifier === "next/navigation" && parent.startsWith(HOME)) return { shortCircuit: true, url: "virtual:address" };
    if (specifier === "node:dns/promises" && parent.startsWith(HOME)) return { shortCircuit: true, url: "virtual:dns" };
    const path = specifier.startsWith("@/") ? resolve(SRC, specifier.slice(2)) : specifier.startsWith(".") && parent.startsWith(HOME) ? resolve(dirname(fileURLToPath(parent)), specifier) : null;
    const file = path && [path, `${path}.ts`].find((one) => one.endsWith(".ts") && existsSync(one));
    // What a file imports belongs to the same copy as the file.
    return file ? { shortCircuit: true, url: pathToFileURL(file).href + new URL(parent).search } : next(specifier, context);
  },
  load: (url, context, next) => (VIRTUAL.has(url) ? { shortCircuit: true, format: "module", source: VIRTUAL.get(url) } : next(url, context)),
});

export const NODE = "https://node.bloodclient.app";
const NAMES = ["BLOOD_RPC_URL", "NEXT_PUBLIC_RPC_URL", "NODE_URL", "STATE_URL", "SEND_KEY"];

/** What a page of the node answers to a body, or to nothing. It may as well be a promise that never comes. */
export type Page = (body: string, headers?: Headers) => unknown;
/** One that takes a question and never says anything, like a connection that has died. */
export const mute: Page = () => new Promise(() => undefined);

type Params = Record<string, string | string[]>;

let copies = 0;
/**
 * A site that has just been started. `pages` are those of the node: by their path without what comes after a question mark, or
 * by the beginning of it if it ends with a star. A page answers with JSON, with a whole Response, or with 503 if it is not
 * here. Questions to the RPC are at `rpc <method>`, and pages of other sites at their whole address. `asked` says how often
 * each was asked for. With `same` it is another server of the site before it.
 */
export function site(pages: Record<string, Page>, same = false) {
  for (const name of NAMES) delete process.env[name];
  process.env.NODE_URL = NODE;
  if (!same) Object.assign(globalThis, { inCommon: new Map() });
  // What all routes of one server share.
  Object.assign(globalThis, { bloodList: undefined, bloodFaces: undefined });
  const copy = ++copies;
  const asked = new Map<string, number>();
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const { href, origin, pathname } = new URL(String(input));
    const body = typeof init?.body === "string" ? init.body : "";
    const question = pathname === "/state/rpc" ? (JSON.parse(body) as { method: string; params: unknown[] }) : null;
    const name = origin !== NODE ? href : question ? `rpc ${question.method}` : pathname;
    asked.set(name, (asked.get(name) ?? 0) + 1);
    const page = pages[name] ?? Object.entries(pages).find(([path]) => path.endsWith("*") && name.startsWith(path.slice(0, -1)))?.[1];
    if (!page) return new Response("", { status: 503 });
    const signal = init?.signal;
    const answer = await Promise.race([
      page(question ? JSON.stringify(question.params) : body, new Headers(init?.headers)),
      new Promise((_, reject) => signal?.addEventListener("abort", () => reject(signal.reason), { once: true })),
    ]);
    if (answer instanceof Response) return answer;
    return Response.json(question ? { jsonrpc: "2.0", id: 1, result: answer } : answer);
  }) as typeof fetch;
  const load = <T,>(path: string) => import(`${pathToFileURL(resolve(SRC, path)).href}?copy=${copy}`) as Promise<T>;
  /** The answer that a visitor gets who opens this address. */
  const open = async (route: string, params: Params, search = "") => {
    const { GET } = await load<{ GET: (request: Request, context: { params: Promise<Params> }) => Promise<Response> }>(`app/api/${route}/route.ts`);
    return GET(new Request(`https://bloodclient.app/api/${route}${search}`), { params: Promise.resolve(params) });
  };

  /** What is in it, if that is JSON. */
  const get = async (route: string, params: Params, search = ""): Promise<{ status: number; body: Record<string, unknown>; headers: Headers }> => {
    const answer = await open(route, params, search);
    return { status: answer.status, body: (await answer.json()) as Record<string, unknown>, headers: answer.headers };
  };

  return {
    asked,
    load,
    open,
    get,
    /** The same, and how many milliseconds a visitor waits for it. To start the site is not a part of that. */
    async timed(route: string, params: Params, search = "") {
      await load(`app/api/${route}/route.ts`);
      const [answer, ms] = await took(() => get(route, params, search));
      return { ...answer, ms };
    },
  };
}
