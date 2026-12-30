// Packs the signs that our pixel font does not have into `src/assets/signs.gz`, out of the table of GNU Unifont, which
// comes with Debian's and Ubuntu's package `unifont`:
//   node web/scripts/signs.mjs /usr/share/unifont/unifont_all.hex
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { BLOCKS, BYTES, SIDE } from "../src/lib/signs.ts";

/** A line of the table is the code, a colon, and the rows of the sign, all in hexadecimal. */
const table = new Map(readFileSync(process.argv[2], "latin1").split("\n").filter(Boolean).map((line) => line.split(":")));
const parts = BLOCKS.map(([from, to]) => {
  const block = Buffer.alloc((to - from + 1) * BYTES);
  for (let code = from; code <= to; code++) {
    const rows = table.get(code.toString(16).toUpperCase().padStart(code > 0xffff ? 6 : 4, "0"));
    const wide = (rows?.length ?? 0) / SIDE;
    // A narrow one is half as wide and leaves the right half free.
    for (let y = 0; rows && y < SIDE; y++) Buffer.from(rows.slice(y * wide, (y + 1) * wide), "hex").copy(block, (code - from) * BYTES + y * 2);
  }
  return block;
});
const file = gzipSync(Buffer.concat(parts), { level: 9 });
writeFileSync(join(import.meta.dirname, "..", "src", "assets", "signs.gz"), file);
console.log(`${table.size} signs read, ${Math.round(file.length / 1024)} KB written`);
