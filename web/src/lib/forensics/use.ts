"use client";

import { polled } from "../polled";
import type { Picture } from "./judge";

/** `picture` is null while it is asked for, and where nobody knows the coin: then `asked` is true. */
type State = { picture: Picture | null; asked: boolean };

const pictures = polled<State>(10_000, { picture: null, asked: false }, async (mint) => {
  const answer = await fetch(`/api/forensics/${mint}`);
  if (answer.status === 404) return () => ({ picture: null, asked: true });
  if (!answer.ok) throw new Error(`The picture answered ${answer.status}.`);
  const picture: Picture = await answer.json();
  return (had) => (had.picture?.at === picture.at ? had : { picture, asked: true });
});

/** Who belongs together in a coin, once for everybody on the page who looks at it. */
export const usePicture = (mint: string) => pictures.use(mint);
