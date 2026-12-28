"use client";

import { useRef } from "react";
import { mix } from "@/lib/pixels";
import { usePixels } from "@/lib/use-pixels";

/** A box that fills with blood up to `share` of its height, in about `seconds`. */
export function Glass({ share, seconds = 1, className = "", children }: { share: number; seconds?: number; className?: string; children: React.ReactNode }) {
  return (
    <div className={`relative ${className}`}>
      <span className="absolute inset-0 block overflow-hidden rounded-[15px] bg-well" aria-hidden><Blood share={share} seconds={seconds} /></span>
      <div className="relative px-4 pb-3 pt-3.5">{children}</div>
    </div>
  );
}

/** The blood itself: it fills what stands around it from below, in large pixels, and never lies quite still. `rest` pixels
 *  above it stay free for its waves, `from` is where it stands at first, `foot` the ink it ends in. */
export function Blood({ share, seconds = 1, rest = 0, from = share, foot = 4 }: { share: number; seconds?: number; rest?: number; from?: number; foot?: number }) {
  const at = useRef({ level: from, painted: 0 });
  const canvas = usePixels(3, 14, (field, now) => {
    const { width, height } = field;
    const step = Math.min(now - at.current.painted, 0.2);
    at.current.painted = now;
    const { level } = at.current;
    // Most of the way in the time it has, never slower than a hundredth of the height at a time.
    const move = (share - level) * (1 - Math.exp((-4 * step) / seconds));
    at.current.level = Math.abs(share - level) < 0.004 ? share : level + move;
    if (at.current.level <= 0) return;
    const deep = at.current.level * (height - rest);
    const unrest = 1 + Math.min(Math.abs(share - level) * 8, 2);
    for (let x = 0; x < width; x++) {
      const back = Math.round(height - deep - 1.4 + unrest * Math.sin(x / 9 - now * 1.3));
      const top = Math.round(height - deep + unrest * 0.8 * Math.sin(x / 6.5 + now * 1.9) + 0.4 * Math.sin(x / 2.7 - now));
      for (let y = Math.max(back, 0); y < top; y++) field.dot(x, y, 5);
      for (let y = Math.max(top, 0); y < height; y++) field.dot(x, y, y === top ? 9 : y === top + 1 ? 8 : mix(7 - (7 - foot) * ((y - top) / Math.max(height * 0.95, 14)), x, y));
    }
  });
  return <canvas ref={canvas} className="absolute left-0 top-0 [image-rendering:pixelated]" />;
}
