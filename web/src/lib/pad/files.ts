import { ask, sleep, Unsaid } from "../ask.ts";
import type { LaunchForm } from "../launchpad-form.ts";

// What our own server keeps for a coin before it can be made: its picture and its text, and the key of the wallet that its fees
// go to, if they do not go to whoever launches.

const HOME = "https://node.bloodclient.app";
/** Stands in for the address of a text. All of them have the same length. */
export const ANY_TEXT = `${HOME}/m/${"0".repeat(8)}`;
/** A large picture takes a while on a slow line. Our server listens for half an hour, as long as some of it comes every minute. */
const [LONG_MS, SHORT_MS] = [1_800_000, 20_000];
/** The server may be busy, or the line may break. Then it is asked again. Sending the same twice does no harm. */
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

/** Where that lies which this page has sent already. Whoever tries a second time soon does not send the same again. Later it is sent
 *  anew, because our server keeps nothing for ever that nobody launches with. Half an hour is sure there. */
const KEPT_MS = 600_000;
const kept = new Map<File | string, { where: Promise<string>; until: number }>();
function once(what: File | string, keep: () => Promise<string>): Promise<string> {
  const known = kept.get(what);
  if (known && Date.now() < known.until) return known.where;
  const now = { where: keep(), until: Number.POSITIVE_INFINITY };
  kept.set(what, now);
  now.where.then(
    () => (now.until = Date.now() + KEPT_MS),
    () => kept.delete(what),
  );
  return now.where;
}

/** Keeps the picture and the text of the coin with this address, and says where the text is. Both stay for good once the coin is out. */
export async function keepFiles({ picture, name, symbol, description, website, x, telegram }: LaunchForm, mint: string): Promise<string> {
  const image = await once(picture, async () => (await post<{ picture: string }>("/shelf/picture", picture, LONG_MS)).picture);
  const text = JSON.stringify({ mint, name, symbol, description, image, website, twitter: x, telegram });
  try {
    return await once(text, async () => (await post<{ uri: string }>("/shelf/coin", text, SHORT_MS)).uri);
  } catch (error) {
    // If it was refused, the picture may be gone. The next try brings it again.
    if (!(error instanceof Unsaid)) kept.delete(picture);
    throw error;
  }
}

/** The address of a wallet for this coin alone, whose key our server holds. `burn` is the coin that it burns, if it does. Whoever
 *  asks again for the same coin and the same rule gets the same one. */
export async function walletFor(rule: { mint: string; pair: string; fees: "holders" | "burn"; burn: string | null }): Promise<string> {
  const { address } = await post<{ address: string }>("/pad/wallet", JSON.stringify(rule), SHORT_MS);
  return address;
}
