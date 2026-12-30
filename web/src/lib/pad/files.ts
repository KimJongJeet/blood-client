import { ask, sleep, Unsaid } from "../ask.ts";
import type { LaunchForm } from "../launchpad-form.ts";

// What our own server keeps for a coin before it can be made: its picture and its text for good, and the key of the wallet that
// its fees go to, if they do not go to whoever launches.

const HOME = "https://node.bloodclient.app";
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

/** Whoever tries a second time does not send the same picture again. */
const pictures = new WeakMap<File, Promise<string>>();
function keepPicture(file: File): Promise<string> {
  const known = pictures.get(file);
  if (known) return known;
  const kept = post<{ picture: string }>("/shelf/picture", file, LONG_MS).then(({ picture }) => picture);
  pictures.set(file, kept);
  kept.catch(() => pictures.delete(file));
  return kept;
}

/** Keeps the picture and the text of a coin, and says where the text is. */
export async function keepFiles({ picture, name, symbol, description, website, x, telegram }: LaunchForm): Promise<string> {
  const image = await keepPicture(picture);
  const { uri } = await post<{ uri: string }>("/shelf/coin", JSON.stringify({ name, symbol, description, image, website, twitter: x, telegram }), SHORT_MS);
  return uri;
}

/** The address of a wallet for this coin alone, whose key our server holds. `burn` is the coin that it burns, if it does. */
export async function walletFor(rule: { mint: string; pair: string; fees: "holders" | "burn"; burn: string | null }): Promise<string> {
  const { address } = await post<{ address: string }>("/pad/wallet", JSON.stringify(rule), SHORT_MS);
  return address;
}
