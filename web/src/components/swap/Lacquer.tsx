"use client";

import { type RefObject, useEffect, useRef } from "react";
import { Cabinet } from "@/lib/cabinet";
import { usePixels } from "@/lib/use-pixels";

/** CSS pixels to a pixel, as on the swap card. */
const SIZE = 3;

/** The cabinet behind a window. Its blood runs down between the title and the button that closes it. */
export function Lacquer({ title, name, close }: { title: string; name: RefObject<HTMLElement | null>; close: RefObject<HTMLElement | null> }) {
  const picture = useRef<Cabinet>(null);
  picture.current ??= new Cabinet();
  const canvas = usePixels((width) => width / Math.round(width / SIZE), 20, (field, seconds, size) => {
    const cabinet = picture.current!;
    if (!cabinet.fits(field)) {
      const { left, top } = canvas.current!.getBoundingClientRect();
      const [words, key] = [name.current!.getBoundingClientRect(), close.current!.getBoundingClientRect()];
      cabinet.build(field, [Math.round((words.right - left) / size), Math.round((key.left - left) / size)], Math.round((key.bottom - top) / size));
    }
    cabinet.paint(field, seconds, matchMedia("(prefers-reduced-motion: reduce)").matches);
  });
  useEffect(() => {
    picture.current!.stale = true;
  }, [title]);
  return <canvas ref={canvas} aria-hidden className="absolute left-0 top-0 -z-10 [image-rendering:pixelated]" />;
}
