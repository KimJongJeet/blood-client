import { readFile } from "node:fs/promises";
import { join } from "node:path";

let picture: Promise<Uint8Array<ArrayBuffer> | null> | undefined;

/** What the links of all pages show that have no card of their own. */
export const pictureOfTheSite = () =>
  (picture ??= readFile(join(process.cwd(), "public/og.jpg"))
    .then((file) => new Uint8Array(file))
    .catch(() => null));
