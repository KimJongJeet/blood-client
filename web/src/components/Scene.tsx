"use client";

import { ArrowRight } from "@phosphor-icons/react";
import { useEffect, useRef } from "react";
import { DROPS } from "@/lib/art";
import { useFeed } from "@/lib/feed";
import { feetOf } from "@/lib/outline";
import { Shore, type Stage } from "@/lib/shore";
import { usePixels } from "@/lib/use-pixels";
import { ButtonLink } from "./Button";
import { Pixels } from "./Pixels";
import { SwapCard } from "./trade/SwapCard";

/** The first panel: what this is, the card to swap with, and the bloody sea behind both. */
export function Scene() {
  const { live } = useFeed();
  const frame = useRef<HTMLElement>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const gap = useRef<HTMLDivElement>(null);
  const shore = useRef<Shore>(null);
  shore.current ??= new Shore();
  const stale = useRef(true);
  const passed = useRef<number | null>(null);

  /** The room under the words and the feet of the headline's letters, in pixels of the picture. */
  const stage = (size: number): Stage => {
    const [room, panel] = [gap.current!.getBoundingClientRect(), frame.current!.getBoundingClientRect()];
    const to = (at: number, from: number) => Math.round((at - from) / size);
    return {
      room: { left: to(room.left, panel.left), top: to(room.top, panel.top), right: to(room.right, panel.left), bottom: to(room.bottom, panel.top) },
      letters: feetOf(title.current!, frame.current!).map(([x, y]) => [Math.round(x / size), Math.floor(y / size)]),
    };
  };
  const canvas = usePixels((width) => (width < 480 ? 2 : width < 900 ? 3 : 4), 20, (field, seconds, size) => {
    const picture = shore.current!;
    if (stale.current || !picture.fits(field)) picture.build(field, stage(size));
    stale.current = false;
    picture.paint(field, seconds);
  });

  useEffect(() => void document.fonts.ready.then(() => (stale.current = true)), []);
  useEffect(() => {
    if (!live) return;
    if (passed.current !== null) shore.current!.bleed(Math.max(live.passed - passed.current, 0));
    passed.current = live.passed;
    shore.current!.flare(live.beats.map(([id]) => id));
  }, [live]);

  return (
    <section ref={frame} className="relative overflow-hidden rounded-[22px] bg-black">
      <canvas ref={canvas} aria-hidden className="absolute left-0 top-0 [image-rendering:pixelated]" />
      <div className="relative grid grid-cols-[minmax(0,1fr)] gap-x-6 p-3.5 pt-9 sm:p-8 lg:min-h-[650px] lg:grid-cols-[minmax(0,1fr)_440px] lg:p-10 xl:grid-cols-[minmax(0,1fr)_462px] xl:p-[55px]">
        <div className="flex flex-col max-sm:px-2">
          <p className="flex items-center gap-2.5 text-[17px] font-[650] text-[#ffb0ab]">
            <Pixels art={DROPS} className="h-[18px] w-7" /> Solana client written in Blood
          </p>
          <h1 ref={title} className="mt-3 whitespace-nowrap font-display text-[clamp(1.85rem,8.7vw,3.9rem)] leading-[1.1] tracking-[-0.041em] lg:text-[clamp(2.7rem,calc((100vw-560px)/9),3.9rem)]">Every block. Verified.</h1>
          <p className="mt-3 max-w-[34rem] text-[clamp(1.05rem,1.4vw,1.19rem)] leading-[1.5] text-white/90">Blood-first bare-metal state: direct P2P block verification, 0.01 ms NVMe reads, Prophet QUIC writes, and 0%-fee swaps. External fallback only for unexecuted replay.</p>
          <div className="pair mt-5 sm:w-fit">
            <ButtonLink href="/rpc" look="bone" after={ArrowRight}>Open Blood RPC</ButtonLink>
            <ButtonLink href="/screener" look="quiet" after={ArrowRight}>Live Screener</ButtonLink>
          </div>
          <p className="mt-3.5 font-mono text-[12px] leading-[1.6] text-white/60 tabular-nums">
            <span className="whitespace-nowrap">0.01 ms hot NVMe</span> ·{" "}
            <span className="whitespace-nowrap">Direct P2P verify (0 external RPC in node/)</span> ·{" "}
            <span className="whitespace-nowrap">Prophet QUIC writes</span> ·{" "}
            <span className="whitespace-nowrap">0% swap fee</span>
          </p>
          <div ref={gap} className="h-[190px] sm:h-[270px] lg:h-auto lg:min-h-[180px] lg:flex-1" />
        </div>
        <SwapCard />
      </div>
    </section>
  );
}
