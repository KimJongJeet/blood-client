// Starts the heart: settings, chain, loop, feed.
import { connect } from "./chain/index.ts";
import { feed } from "./feed.ts";
import { Heart } from "./heart.ts";
import { discreet, settings as read, type Settings } from "./settings.ts";

const words = (error: unknown) => (error instanceof Error ? error.message : String(error));

let settings: Settings;
try {
  settings = read(process.env);
} catch (error) {
  console.error(words(error));
  process.exit(1);
}

const hide = discreet(settings);
const say = (line: string) => console.log(hide(line));
function die(error: unknown): never {
  say(error instanceof Error ? (error.stack ?? error.message) : String(error));
  process.exit(1);
}

// The heart may stop at any moment: the next one waits until everything this one sent has landed or died.
for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, () => process.exit(0));
process.on("uncaughtException", die);
// Something in the background gave up. The loop asks again by itself.
process.on("unhandledRejection", (error) => say(`In the background: ${words(error)}`));

/** Keeps only origin + safe path segments (never credentials, query params, fragments, or key-like path tokens). */
function safeEndpoint(raw: string): string {
  try {
    const url = new URL(raw);
    const segments = url.pathname
      .split("/")
      .map((segment) => (segment === "" || /^v\d+$/i.test(segment) || (/^[a-z-]+$/i.test(segment) && segment.length <= 16) ? segment : "(hidden)"));
    const pathname = segments.join("/");
    return `${url.origin}${pathname === "/" ? "" : pathname}`;
  } catch {
    return "(hidden)";
  }
}

const { rpc, rpcs, nodeUrl, secret, wallet, owner, live, coin, host, port } = settings;
const primary = safeEndpoint(rpc);
const fallbacks = Math.max(0, rpcs.length - 1);
const node = nodeUrl ? safeEndpoint(nodeUrl) : null;
const heart = new Heart(connect({ rpc, rpcs, nodeUrl, secret, wallet, owner, live }), settings, say);
feed(() => heart.bank, { live, wallet, coin, rpc: primary, rpcs: rpcs.length, node }).listen(port, host, () => {
  say(`The heart of ${wallet} is awake. It looks for the coin ${coin} and answers on http://${host}:${port}/bank.`);
  console.log(`RPC: ${primary} (${fallbacks} fallback${fallbacks === 1 ? "" : "s"}); Blood Node QUIC: ${node ?? "off"}.`);
  if (live) say("It may send transactions. Every fee buys the coin back.");
  else say(secret ? "It only watches: LIVE is not true." : "It only watches: it has no key.");
});
heart.run().catch(die);
