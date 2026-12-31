import "server-only";
import { PublicKey } from "@solana/web3.js";
import { unstable_cache } from "next/cache";
import { after } from "next/server";
import { readFromChain, readFromNode } from "./about-server";
import { fetchFile, readCoinFile } from "./coin-file";
import { COIN_IMAGE_MAX_BYTES, extractMetadataImageUrl } from "./coin-image";
import { small } from "./small-picture";

// The pictures of coins as a long list shows them: so small that many of them go into one answer. Drawn once for all servers of the site.

/** As many pixels as the lists need on a sharp screen. */
const SIDE = 80;
/** One that moves can be many times as large. It has its own address, and stands here as `ALONE`. */
const MOST_BYTES = 6_000;
/** What a list gets: the picture as an address that a browser can show, 1 if it has to fetch it by itself, and null as long as there is none. */
export type Face = string | 1 | null;
const ALONE = 1;
const DAY = 86_400;

/** So many are remembered and so many looked for at a time, those first that were asked for last. Nobody waits longer than this. */
const [KEPT, AT_ONCE, PATIENCE_MS] = [2_000, 32, 250];
/** After a failure nobody looks again for so long, and each time for twice as long: the places where pictures lie turn away who asks too often. */
const [AGAIN_MS, LONGEST_MS] = [2_500, 300_000];

/** What fails is not kept. */
async function draw(mint: string): Promise<string | 1> {
  // Our engine has seen most coins being made. The others have it written in an account.
  const uri = (await readFromNode(mint))?.uri || (await readFromChain(mint, new PublicKey(mint))).meta?.uri;
  const file = await fetchFile(extractMetadataImageUrl(await readCoinFile(uri)), COIN_IMAGE_MAX_BYTES);
  const image = file && (await small(file, SIDE));
  if (!image) throw new Error("This coin has no picture yet");
  return image.bytes.length > MOST_BYTES ? ALONE : `data:${image.contentType};base64,${Buffer.from(image.bytes).toString("base64")}`;
}
/** The cache is searched by the text of the function, and that may look different after every build. */
const drawn = unstable_cache(Object.assign(draw, { toString: () => "face" }), ["1"], { revalidate: DAY });

type Store = { faces: Map<string, { face: Face; until: number; tries: number }>; flying: Map<string, Promise<void>>; waiting: (() => void)[]; busy: number };
/** One for all routes of this server, which may each have a copy of this file. */
const home = globalThis as { bloodFaces?: Store };
const store: Store = (home.bloodFaces ??= { faces: new Map(), flying: new Map(), waiting: [], busy: 0 });
const { faces, flying, waiting } = store;

async function look(mint: string) {
  if (store.busy >= AT_ONCE) await new Promise<void>((go) => waiting.push(go));
  store.busy++;
  const face = await drawn(mint).catch(() => null);
  store.busy--;
  waiting.pop()?.();
  const tries = (faces.get(mint)?.tries ?? 0) + 1;
  faces.delete(mint);
  faces.set(mint, { face, until: face ? Infinity : Date.now() + Math.min(AGAIN_MS * 2 ** (tries - 1), LONGEST_MS), tries });
  if (faces.size > KEPT) faces.delete(faces.keys().next().value!);
}

/** Looks for the pictures that are not here yet. */
export function prepareFaces(mints: string[]): Promise<unknown> {
  const missing = mints.filter((mint) => !((faces.get(mint)?.until ?? 0) > Date.now()));
  for (const mint of missing) if (!flying.has(mint)) flying.set(mint, look(mint).finally(() => flying.delete(mint)));
  return Promise.all(missing.map((mint) => flying.get(mint)));
}

/** Those that are here already, by the address of the coin. */
export const facesHere = (mints: string[]): Record<string, string | 1> =>
  Object.fromEntries(mints.flatMap((mint) => { const face = faces.get(mint)?.face; return face ? [[mint, face] as const] : []; }));

/** Those of these coins that are here in a moment. The others come with a later answer. */
export async function readFaces(mints: string[]): Promise<Face[]> {
  const all = prepareFaces(mints);
  after(() => all);
  await Promise.race([all, new Promise((over) => setTimeout(over, PATIENCE_MS))]);
  return mints.map((mint) => faces.get(mint)?.face ?? null);
}
