"use client";

import { useEffect, useRef } from "react";
import { inSight } from "./in-sight";

export type Paint = (context: CanvasRenderingContext2D, width: number, height: number, seconds: number) => void;

/** Repaints a 2D canvas while it is on screen: on every frame, or once a second for readers who asked
 *  for less motion. `paint` works in CSS pixels. */
export function useCanvas(paint: Paint) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const latest = useRef(paint);
  latest.current = paint;

  useEffect(() => {
    const element = canvas.current;
    const context = element?.getContext("2d");
    if (!element || !context) return;
    const calm = matchMedia("(prefers-reduced-motion: reduce)");
    let frame = 0;
    let painted = -Infinity;
    const loop = (now: number) => {
      frame = requestAnimationFrame(loop);
      if (calm.matches && now - painted < 1000) return;
      painted = now;
      const scale = Math.min(devicePixelRatio || 1, 2);
      const [width, height] = [element.clientWidth, element.clientHeight];
      if (element.width !== Math.round(width * scale) || element.height !== Math.round(height * scale)) {
        element.width = Math.round(width * scale);
        element.height = Math.round(height * scale);
      }
      context.setTransform(scale, 0, 0, scale, 0, 0);
      context.clearRect(0, 0, width, height);
      latest.current(context, width, height, now / 1000);
    };
    const sight = new IntersectionObserver((seen) => {
      cancelAnimationFrame(frame);
      if (inSight(seen)) frame = requestAnimationFrame(loop);
    });
    sight.observe(element);
    return () => {
      sight.disconnect();
      cancelAnimationFrame(frame);
    };
  }, []);

  return canvas;
}
