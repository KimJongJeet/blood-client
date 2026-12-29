"use client";

import { useRef } from "react";
import { Night, type Subject } from "@/lib/night";
import { usePixels } from "@/lib/use-pixels";

/** The top of a page: its title and one sentence over a dark sky, and a picture of what it is about. */
export function Banner({ title, lead, ...subject }: { title: string; lead: string } & Subject) {
  const night = useRef<Night>(null);
  night.current ??= new Night();
  const frame = useRef<HTMLElement>(null);
  const spot = useRef<HTMLSpanElement>(null);
  const words = useRef<HTMLDivElement>(null);
  const canvas = usePixels((width) => (width < 640 ? 3 : 5), 12, (field, seconds, size) => {
    if (!night.current!.fits(field)) {
      const panel = frame.current!.getBoundingClientRect();
      const [room, text] = [spot.current?.getBoundingClientRect() ?? panel, words.current!.getBoundingClientRect()];
      night.current!.build(field, subject, {
        x: Math.round((room.left + room.width / 2 - panel.left) / size),
        y: Math.round((room.top + room.height / 2 - panel.top) / size),
        r: Math.floor(room.width / 2 / size),
        words: { top: Math.floor((text.top - panel.top) / size), right: Math.ceil((text.right - panel.left) / size) },
      });
    }
    night.current!.paint(field, seconds);
  });

  return (
    <header ref={frame} className="relative overflow-hidden rounded-[20px] bg-black">
      <canvas ref={canvas} aria-hidden className="absolute left-0 top-0 [image-rendering:pixelated]" />
      {!subject.art && (
        <div
          aria-hidden
          className="pointer-events-none absolute inset-0 bg-black/62 sm:bg-gradient-to-r sm:from-black/88 sm:via-black/65 sm:to-transparent"
        />
      )}
      <div className="relative flex min-h-[196px] items-center gap-4 p-5 pt-9 sm:min-h-[246px] sm:gap-10 sm:p-10 sm:pr-14">
        <div ref={words} className={`min-w-0 ${subject.art ? "flex-1" : "max-w-[30rem]"}`}>
          <h1 className="text-balance font-display text-[clamp(2rem,4.4vw,3.5rem)] leading-[1.06]">{title}</h1>
          <p className="mt-3 max-w-[54ch] text-pretty text-[17px] leading-[1.55] text-white/85 sm:mt-4 sm:text-[18px]">{lead}</p>
        </div>
        {subject.art && <span ref={spot} aria-hidden className="size-[96px] shrink-0 self-start sm:size-[176px] sm:self-center" />}
      </div>
    </header>
  );
}
