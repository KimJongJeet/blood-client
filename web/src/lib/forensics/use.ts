"use client";

import { polled } from "../polled";
import type { Picture } from "./judge";

/** `picture` is null while it is asked for, and where nobody knows the coin: then `asked` is true. `failed`: it was asked for and did not
 *  come, and it is asked for again. */
type State = { picture: Picture | null; asked: boolean; failed: boolean };

const pictures = polled<State>(10_000, { picture: null, asked: false, failed: false }, async (mint) => {
  try {
    const answer = await fetch(`/api/forensics/${mint}`);
    if (answer.status === 404) return () => ({ picture: null, asked: true, failed: false });
    if (!answer.ok) throw new Error(`The picture answered ${answer.status}.`);
    const picture: Picture = await answer.json();
    return (had) => (had.picture?.at === picture.at ? had : { picture, asked: true, failed: false });
  } catch (error) {
    pictures.set(mint, (had) => (had.picture || had.failed ? had : { ...had, failed: true }));
    throw error;
  }
});

/** Who belongs together in a coin, once for everybody on the page who looks at it. Whoever shows only a part of it says how often that
 *  has to be new. */
export const usePicture = (mint: string, every?: number) => pictures.use(mint, every);
