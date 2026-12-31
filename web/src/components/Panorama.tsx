"use client";

import { type ReactNode, useEffect, useRef } from "react";
import { type Box, Panorama as Night, type Show } from "@/lib/panorama";
import { usePixels } from "@/lib/use-pixels";

/** The top of an inner page that is one large living picture, as on the front page: the title and one sentence stand in it,
 *  `children` is what one can do, and `over` lies over the free part of the picture. With a `card` that stands on the
 *  right, as the swap card does on the front page, and the picture is about what is left under the words. With `whole` the
 *  picture is as wide as the window, and with a card as high as well: it is the page then. `pace` is how often a second it
 *  is painted. `second` says that another title stands above this one. */
export function Panorama({ title, lead, show, high = "lg:min-h-[560px]", pace = 20, whole = false, second = false, over, card, children }: { title: string; lead: string; show: Show; high?: string; pace?: number; whole?: boolean; second?: boolean; over?: ReactNode; card?: ReactNode; children?: ReactNode }) {
  const night = useRef<Night>(null);
  night.current ??= new Night();
  const frame = useRef<HTMLElement>(null);
  const words = useRef<HTMLDivElement>(null);
  const room = useRef<HTMLDivElement>(null);
  const canvas = usePixels((width) => (width < 480 ? 2 : width < 900 ? 3 : 4), pace, (field, seconds, size) => {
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

  const Title = second ? "h2" : "h1";
  const said = (
    <div ref={words} className="h-fit w-fit">
      <Title className="text-balance font-display text-[clamp(2.3rem,5vw,4rem)] leading-[1.03]">{title}</Title>
      <p className="mt-3 max-w-[34ch] text-pretty text-[18px] leading-[1.5] text-white/90 sm:text-[20px]">{lead}</p>
      {children && <div className="mt-6">{children}</div>}
    </div>
  );
  const picture = <canvas ref={canvas} aria-hidden className="absolute left-0 top-0 [image-rendering:pixelated]" />;

  if (card) {
    return (
      <header ref={frame} className={`relative overflow-hidden bg-black ${whole ? "lg:flex lg:min-h-[calc(100dvh-61px)] lg:items-center" : "rounded-[22px]"}`}>
        {picture}
        <div className={`relative grid grid-cols-[minmax(0,1fr)] gap-x-6 lg:grid-cols-[minmax(0,1fr)_440px] xl:grid-cols-[minmax(0,1fr)_462px] ${whole ? "wrap py-9 lg:py-5" : `p-3.5 pt-9 sm:p-8 lg:p-10 xl:p-[55px] ${high}`}`}>
          <div className="flex flex-col max-sm:px-2">
            {said}
            <div ref={room} className="relative h-[230px] sm:h-[300px] lg:h-auto lg:min-h-[200px] lg:flex-1">{over}</div>
          </div>
          {card}
        </div>
      </header>
    );
  }
  return (
    <header ref={frame} className={`relative overflow-hidden bg-black ${whole ? "" : "rounded-[22px]"}`}>
      {picture}
      <div className={`relative grid grid-cols-[minmax(0,1fr)] gap-x-8 lg:grid-cols-[minmax(0,26rem)_minmax(0,1fr)] ${whole ? "wrap pt-10 lg:items-stretch lg:py-10" : "p-5 pt-10 sm:p-9 sm:pt-12 lg:p-[52px]"} ${high}`}>
        {said}
        <div ref={room} className="relative h-[300px] sm:h-[360px] lg:h-auto">{over}</div>
      </div>
    </header>
  );
}
