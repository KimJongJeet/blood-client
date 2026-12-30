"use client";

import { useEffect, useState } from "react";
import { Leader } from "@/components/Leader";
import { BlockLink, Proof } from "@/components/Proof";
import type { Downpour, Fallen } from "@/lib/downpour";

/** What falls is a hundred times too fast to read, so a new row comes only so often, as soon as the list is full. */
const ROWS = 13;
const EVERY_MS = 650;
const AT_FIRST_MS = 90;

/** Shreds out of the rain, one after the other: of which block, which of its shreds, who sent it, and how long after the
 *  first one of the block it was there. */
export function Falling({ rain }: { rain: Downpour }) {
  const [rows, setRows] = useState<Fallen[]>([]);
  const full = rows.length > ROWS;
  useEffect(() => {
    const id = setInterval(() => {
      rain.pass(performance.now() / 1000);
      const last = rain.last;
      if (last) setRows((had) => (had[0] === last ? had : [last, ...had].slice(0, ROWS + 1)));
    }, full ? EVERY_MS : AT_FIRST_MS);
    return () => clearInterval(id);
  }, [rain, full]);
  return (
    <Proof
      title="Falling now"
      heads={[["Block"], ["Shred"], ["Leader"], ["After first", "text-right max-sm:hidden"]]}
      columns="grid-cols-[6.6rem_2.7rem_minmax(0,1fr)] sm:grid-cols-[6.6rem_3rem_minmax(0,1fr)_5.3rem]"
      rows={ROWS}
      lines={rows.map(({ slot, shred, leader, after }) => ({ key: `${slot}/${shred}`, cells: [<BlockLink key="block" slot={slot} />, shred, <Leader key="leader" name={leader} />, `${after.toFixed(1)} ms`] }))}
    />
  );
}
