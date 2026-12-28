"use client";

import { useRef } from "react";
import { PICTURES } from "@/lib/art";
import type { Launches } from "@/lib/launches";
import { useSol } from "@/lib/market";
import { Night } from "@/lib/night";
import { usePixels } from "@/lib/use-pixels";
import { Search } from "./Search";

/** The top of the page: its name, what goes on right now, and the way to any other coin. */
export function Strip({ launches }: { launches: Launches | null }) {
  const sol = useSol();
  const night = useRef<Night>(null);
  night.current ??= new Night();
  const frame = useRef<HTMLDivElement>(null);
  const spot = useRef<HTMLSpanElement>(null);
  const words = useRef<HTMLDListElement>(null);
  const wide = useRef(0);
  const canvas = usePixels(3, 12, (field, seconds, size) => {
    // The figures get wider when they come: no drop may fall across them.
    if (!night.current!.fits(field) || Math.abs(words.current!.offsetWidth - wide.current) > 8) {
      wide.current = words.current!.offsetWidth;
      const [panel, room, text] = [frame, spot, words].map((one) => one.current!.getBoundingClientRect());
      night.current!.build(field, { art: PICTURES.screener }, {
        x: Math.round((room.left + room.width / 2 - panel.left) / size),
        y: Math.round((room.top + room.height / 2 - panel.top) / size),
        r: Math.floor(room.width / 2 / size),
        words: { top: 7, right: Math.ceil((text.right - panel.left) / size) },
      });
    }
    night.current!.paint(field, seconds);
  });

  const figures = [
    [launches && launches.minute > 0 ? String(launches.minute) : "-", "new in a minute"],
    [launches && launches.late > 0 ? `${(launches.late / 1000).toFixed(1)} s` : "-", "behind the block"],
    [launches ? launches.coins.length.toLocaleString("en-US") : "-", "followed"],
    [sol === null ? "-" : `$${sol.toFixed(2)}`, "SOL"],
  ];
  return (
    <header className="relative z-[25]">
      <div ref={frame} aria-hidden className="absolute inset-0 overflow-hidden rounded-[16px] bg-black max-lg:bottom-auto max-lg:h-[76px]">
        <canvas ref={canvas} className="absolute left-0 top-0 [image-rendering:pixelated]" />
      </div>
      <div className="relative flex items-center gap-x-7 lg:h-[84px] lg:pl-3 lg:pr-4 xl:gap-x-10 max-lg:flex-wrap max-lg:gap-y-3">
        <div className="flex items-center gap-4 max-lg:h-[76px] max-lg:w-full max-lg:pl-2">
          <span ref={spot} aria-hidden className="size-[78px] shrink-0" />
          <h1 className="font-display text-[30px] leading-none">Screener</h1>
        </div>
        <dl ref={words} className="flex items-center gap-x-7 max-lg:w-full max-lg:justify-between max-lg:gap-x-2 lg:rounded-[10px] lg:bg-black/65 lg:px-3.5 lg:py-1.5 lg:backdrop-blur-[2px] xl:gap-x-10">
          {figures.map(([figure, what]) => (
            <div key={what} className={`flex flex-col-reverse whitespace-nowrap ${what === "followed" ? "lg:max-xl:hidden" : ""}`}>
              <dt className="mt-1 text-[13px] leading-[1.2] tracking-[-0.01em] text-white/65">{what === "followed" && <span className="max-sm:hidden">coins </span>}{what}</dt>
              <dd className="figures min-w-[3.25em] text-[19px] sm:text-[23px]">{figure}</dd>
            </div>
          ))}
        </dl>
        <Search className="max-lg:w-full lg:ml-auto lg:w-[260px] xl:w-[340px] min-[90rem]:w-[400px]" />
      </div>
    </header>
  );
}
