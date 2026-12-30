"use client";

import { ArrowRight } from "@phosphor-icons/react";
import Link from "next/link";
import { type CSSProperties, useEffect, useRef, useState } from "react";
import { Road } from "@/lib/climb";
import { Panorama as Night } from "@/lib/panorama";
import { STEPS } from "@/lib/road";
import { usePixels } from "@/lib/use-pixels";
import { STRIPS } from "@/lib/way";

const percent = (part: number) => `${(part * 100).toFixed(2)}%`;

/** The road of /roadmap on the front page: one wide strip with a name under every lantern. Where that has no room only the
 *  part around the coach is seen. */
export function RoadStrip() {
  const [road] = useState(() => new Road(true));
  const night = useRef<Night>(null);
  night.current ??= new Night();
  const canvas = usePixels((width) => (width < 480 ? 2 : width < 900 ? 3 : 4), 20, (field, seconds) => {
    const { width: right, height: bottom } = field;
    if (!night.current!.fits(field, road)) night.current!.build(field, road, { words: { left: 0, top: 0, right: 0, bottom: 0 }, room: { left: 0, top: 0, right, bottom }, phone: matchMedia("(width < 80rem)").matches });
    night.current!.paint(field, seconds, road);
  });
  useEffect(() => void (road.calm = matchMedia("(prefers-reduced-motion: reduce)").matches), [road]);

  return (
    <section id="roadmap" className="group relative mt-14 scroll-mt-24">
      <div className="flex flex-wrap items-center gap-x-6 gap-y-2">
        <h2 className="font-display text-[34px] leading-[1.13]">Roadmap</h2>
        {/* All of the strip leads there. */}
        <Link href="/roadmap" className="flex items-center gap-2 text-[17px] font-semibold text-accent transition-colors after:absolute after:inset-0 after:z-10 group-hover:text-white">
          All steps <ArrowRight size={18} weight="bold" className="transition-transform group-hover:translate-x-1" />
        </Link>
      </div>
      <div className="relative mt-5 h-[288px] xl:h-[304px] overflow-hidden rounded-[18px] bg-black">
        <canvas ref={canvas} aria-hidden className="absolute left-0 top-0 [image-rendering:pixelated]" />
        <ol>
          {STEPS.map(({ name, done, building }, i) => {
            const [all, near] = [STRIPS.wide.lanterns[i], STRIPS.tall.lanterns.find(({ step }) => step === i)];
            return (
              <li
                key={name}
                style={{ "--x": percent(all.x), "--y": percent(all.y), "--tx": percent(near?.x ?? 0), "--ty": percent(near?.y ?? 0), "--row": i % 3 } as CSSProperties}
                className={`absolute left-[var(--tx)] top-[calc(var(--ty)+22px)] -translate-x-1/2 whitespace-nowrap text-[16px] font-semibold leading-[22px] xl:left-[var(--x)] xl:top-[calc(var(--y)+24px+var(--row)*25px)] ${near ? "" : "max-xl:hidden"} ${done ? "text-white" : building ? "text-accent" : "text-white/70"}`}
              >
                {name}
              </li>
            );
          })}
        </ol>
      </div>
    </section>
  );
}
