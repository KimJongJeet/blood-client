"use client";

import { useState } from "react";
import { count } from "@/lib/format";
import type { Field } from "@/lib/pixels";
import { usePixels } from "@/lib/use-pixels";

/** Pixels from one second to the next, at least. */
const LEAST = 4;

/** One drip for every second of the last minute, as long as it had packets. The newest hangs at the right. */
export function Minute({ rate }: { rate: number[] }) {
  const [chosen, setChosen] = useState<number | null>(null);
  const [shown, setShown] = useState(60);
  const seconds = rate.slice(-shown);
  const most = Math.max(...seconds, 1);

  const canvas = usePixels((width) => (width < 640 ? 2 : 4), 12, (field: Field, now) => {
    const { width, height } = field;
    const room = Math.min(Math.floor(width / LEAST), 60);
    if (room !== shown) setShown(room);
    field.rect(0, 0, width, 2, 7);
    seconds.forEach((packets, i) => {
      const x = Math.floor(((i + 0.5) * width) / seconds.length) - 1;
      const newest = i === seconds.length - 1;
      const foot = Math.round((packets / most) * (height - 3)) + (newest ? Math.round(Math.sin(now * 5) - 1) : 0);
      const [body, light] = i === chosen ? [12, 13] : newest ? [9, 12] : [7, 9];
      field.rect(x - 1, 2, 4, 1, 7);
      field.rect(x, 1, 2, foot, body);
      field.rect(x, 3, 1, foot - 4, light);
      field.rect(x - 1, foot - 3, 4, 3, body);
      field.dot(x - 1, foot - 2, light);
    });
  });

  const packets = chosen === null ? undefined : seconds[chosen];
  const ago = chosen === null ? 0 : seconds.length - 1 - chosen;
  return (
    <section className="card p-5 sm:p-8">
      <div className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1">
        <h2 className="font-display text-[28px] leading-[1.13]">{shown < 60 ? `The last ${shown} seconds` : "The last minute"}</h2>
        <p className="text-[17px] tabular-nums text-white/70">
          {packets === undefined ? <>most <span className="font-semibold text-white">{count(most)}</span> packets</> : <>{ago ? `${ago} s ago` : "now"} <span className="font-semibold text-white">{count(packets)}</span> packets</>}
        </p>
      </div>
      <div
        className="relative mt-5 h-[200px] touch-pan-y overflow-hidden"
        role="img"
        aria-label={`Packets in each of the last ${shown} seconds, ${count(most)} at most`}
        onPointerMove={({ currentTarget, clientX }) => {
          const { left, width } = currentTarget.getBoundingClientRect();
          setChosen(Math.min(Math.max(Math.floor(((clientX - left) / width) * seconds.length), 0), seconds.length - 1));
        }}
        onPointerLeave={() => setChosen(null)}
      >
        <canvas ref={canvas} className="absolute left-0 top-0 [image-rendering:pixelated]" />
      </div>
    </section>
  );
}
