import { ask, sleep, Unsaid } from "../ask.ts";
import type { LaunchForm } from "../launchpad-form.ts";

// What our own server keeps for a coin before it can be made: its picture and its text for good, and the key of the wallet that
// its fees go to, if they do not go to whoever launches.

const HOME = "https://node.bloodclient.app";
/** Stands in for the address of a text. All of them have the same length. */
export const ANY_TEXT = `${HOME}/m/${"0".repeat(8)}`;
/** A large picture takes a while on a slow line. */
const [LONG_MS, SHORT_MS] = [300_000, 20_000];
/** The server takes only so many at once, and says so. Then it is asked again. Sending the same twice does no harm. */
const [TRIES, WAIT_MS] = [4, 2_000];

async function post<T>(path: string, body: BodyInit, ms: number): Promise<T> {
  for (let left = TRIES; ; left--) {
    try {
      return await ask<T>(HOME + path, { method: "POST", body, signal: AbortSignal.timeout(ms) });
    } catch (error) {
      if (!(error instanceof Unsaid) || left <= 1) throw error;
      await sleep(WAIT_MS);
    }
  }
}

/** Where that lies which this page has sent already. Whoever tries a second time does not send the same again. */
const kept = new Map<File | string, Promise<string>>();
function once(what: File | string, keep: () => Promise<string>): Promise<string> {
  const known = kept.get(what);
  if (known) return known;
  const now = keep();
  kept.set(what, now);
  now.catch(() => kept.delete(what));
  return now;
}

/** Keeps the picture and the text of a coin, and says where the text is. */
export async function keepFiles({ picture, name, symbol, description, website, x, telegram }: LaunchForm): Promise<string> {
  const image = await once(picture, async () => (await post<{ picture: string }>("/shelf/picture", picture, LONG_MS)).picture);
  const text = JSON.stringify({ name, symbol, description, image, website, twitter: x, telegram });
  return once(text, async () => (await post<{ uri: string }>("/shelf/coin", text, SHORT_MS)).uri);
}

/** The address of a wallet for this coin alone, whose key our server holds. `burn` is the coin that it burns, if it does. Whoever
 *  asks again for the same coin and the same rule gets the same one. */
export async function walletFor(rule: { mint: string; pair: string; fees: "holders" | "burn"; burn: string | null }): Promise<string> {
  const { address } = await post<{ address: string }>("/pad/wallet", JSON.stringify(rule), SHORT_MS);
  return address;
}
