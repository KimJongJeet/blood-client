"use client";

import { type ReactNode, useEffect, useRef } from "react";
import { type Box, Panorama as Night, type Show } from "@/lib/panorama";
import { usePixels } from "@/lib/use-pixels";

/** The top of an inner page that is one large living picture, as on the front page: the title and one sentence stand in it,
 *  `children` is what one can do, and `over` lies over the free part of the picture. */
export function Panorama({ title, lead, show, high = "lg:min-h-[560px]", over, children }: { title: string; lead: string; show: Show; high?: string; over?: ReactNode; children?: ReactNode }) {
  const night = useRef<Night>(null);
  night.current ??= new Night();
  const frame = useRef<HTMLElement>(null);
  const words = useRef<HTMLDivElement>(null);
  const room = useRef<HTMLDivElement>(null);
  const canvas = usePixels((width) => (width < 480 ? 2 : width < 900 ? 3 : 4), 20, (field, seconds, size) => {
    if (!night.current!.fits(field, show)) {
      const panel = frame.current!.getBoundingClientRect();
      const box = (element: HTMLElement): Box => {
        const { left, top, right, bottom } = element.getBoundingClientRect();
        return { left: Math.round((left - panel.left) / size), top: Math.round((top - panel.top) / size), right: Math.round((right - panel.left) / size), bottom: Math.round((bottom - panel.top) / size) };
      };
      night.current!.build(field, show, { words: box(words.current!), room: box(room.current!), phone: matchMedia("(width < 64rem)").matches });
    }
    night.current!.paint(field, seconds, show);
  });
  // The words are as wide as their font makes them.
  useEffect(() => void document.fonts.ready.then(() => (show.stale = true)), [show]);

  return (
    <header ref={frame} className="relative overflow-hidden rounded-[22px] bg-black">
      <canvas ref={canvas} aria-hidden className="absolute left-0 top-0 [image-rendering:pixelated]" />
      <div className={`relative grid grid-cols-[minmax(0,1fr)] gap-x-8 p-5 pt-10 sm:p-9 sm:pt-12 lg:grid-cols-[minmax(0,26rem)_minmax(0,1fr)] lg:p-[52px] ${high}`}>
        <div ref={words} className="h-fit">
          <h1 className="text-balance font-display text-[clamp(2.3rem,5vw,4rem)] leading-[1.03]">{title}</h1>
          <p className="mt-3 max-w-[34ch] text-pretty text-[18px] leading-[1.5] text-white/90 sm:text-[20px]">{lead}</p>
          {children && <div className="mt-6">{children}</div>}
        </div>
        <div ref={room} className="relative h-[300px] sm:h-[360px] lg:h-auto">{over}</div>
      </div>
    </header>
  );
}
