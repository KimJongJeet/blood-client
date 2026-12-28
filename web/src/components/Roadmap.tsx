"use client";

import type { CSSProperties } from "react";
import { paintRoad, STEPS } from "@/lib/road";
import { usePixels } from "@/lib/use-pixels";

/** What is done and what comes next, along a vein: across the page, on a phone down its side. `full` is a page of its own. */
export function Roadmap({ full = false }: { full?: boolean }) {
  // The stations stand where the steps begin: `edge` is the padding of the list, `line` the middle of a name.
  // Across the page the last step has half a part more, because no other follows it.
  const canvas = usePixels(3, 14, (field, seconds, size) => {
    const down = field.height > field.width;
    const [edge, line, long, parts] = down ? [28, 14, field.height * size, STEPS.length] : [44, 0, field.width * size, STEPS.length + 0.5];
    paintRoad(field, seconds, STEPS.map((_, i) => Math.round((edge + line + (i * (long - 2 * edge)) / parts) / size)));
  });

  return (
    <section id="roadmap" className={full ? "" : "mt-14 scroll-mt-24"}>
      {!full && <h2 className="font-display text-[34px] leading-[1.13]">Roadmap</h2>}
      <div className={`card relative overflow-hidden ${full ? "" : "mt-5"}`}>
        <div aria-hidden className="absolute inset-y-0 left-3 w-[63px] xl:inset-x-0 xl:inset-y-auto xl:top-1/2 xl:h-[63px] xl:w-auto xl:-translate-y-1/2">
          <canvas ref={canvas} className="absolute left-0 top-0 [image-rendering:pixelated]" />
        </div>
        <ol className="relative grid auto-rows-fr py-7 pl-[92px] pr-5 xl:auto-rows-auto xl:grid-cols-[repeat(8,minmax(0,2fr))_minmax(0,3fr)] xl:grid-rows-[1fr_60px_1fr] xl:px-11 xl:py-10">
          {STEPS.map(({ name, says, done }, i) => (
            <li
              key={name}
              style={{ "--at": `${i + 1} / span ${i + 1 < STEPS.length ? 2 : 1}` } as CSSProperties}
              className={`max-xl:pb-6 xl:border-l xl:pl-4 xl:[grid-column:var(--at)] ${done ? "xl:border-accent/70" : "xl:border-white/20"} ${i % 2 ? "xl:row-start-3 xl:pt-4" : "xl:row-start-1 xl:pb-4"}`}
            >
              <h3 className={`font-display text-[23px] leading-[28px] ${done ? "" : "text-white/75"}`}>
                {name} <span className="sr-only">{done ? "(done)" : "(to come)"}</span>
              </h3>
              <p className={`mt-1 text-pretty text-[16px] leading-[1.45] ${done ? "text-white/75" : "text-white/60"} ${i + 1 < STEPS.length ? "xl:pr-5" : ""}`}>{says}</p>
            </li>
          ))}
        </ol>
      </div>
    </section>
  );
}
