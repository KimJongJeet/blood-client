"use client";

import { type RefObject, useEffect, useRef } from "react";
import type { Box } from "@/lib/panorama";
import { type Now, Transfusion } from "@/lib/transfusion";
import { usePixels } from "@/lib/use-pixels";

/** CSS pixels to a pixel. */
const SIZE = 3;

type Part = RefObject<HTMLElement | null>;

/** The machine behind everything on the card. It stands around what is on the page, wherever that is. */
export function Machine({ parts, now }: { parts: Record<"title" | "tools" | "upper" | "lower" | "screen", Part>; now: Omit<Now, "near"> & { near: RefObject<boolean> } }) {
  const picture = useRef<Transfusion>(null);
  picture.current ??= new Transfusion();
  const canvas = usePixels((width) => width / Math.round(width / SIZE), 20, (field, seconds, size) => {
    const machine = picture.current!;
    if (!machine.fits(field)) {
      const card = canvas.current!.getBoundingClientRect();
      const box = (part: Part): Box => {
        const { left, top, right, bottom } = part.current!.getBoundingClientRect();
        return { left: Math.round((left - card.left) / size), top: Math.round((top - card.top) / size), right: Math.round((right - card.left) / size), bottom: Math.round((bottom - card.top) / size) };
      };
      machine.build(field, { upper: box(parts.upper), lower: box(parts.lower), screen: box(parts.screen), gap: [box(parts.title).right, box(parts.tools).left] });
    }
    machine.paint(field, seconds, { ...now, near: now.near.current }, matchMedia("(prefers-reduced-motion: reduce)").matches);
  });
  // The title is as wide as its font makes it.
  useEffect(() => void document.fonts.ready.then(() => (picture.current!.stale = true)), []);
  return <canvas ref={canvas} aria-hidden className="absolute left-0 top-0 -z-10 [image-rendering:pixelated]" />;
}
