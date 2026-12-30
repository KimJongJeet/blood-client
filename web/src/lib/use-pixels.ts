"use client";

import { useEffect, useRef } from "react";
import { inSight } from "./in-sight";
import { CLEAR, Field } from "./pixels";

export type Paint = (field: Field, seconds: number, size: number) => void;

/** Fills the element around the canvas with a picture in large pixels, `pace` times a second while it is on screen, or once
 *  a second for readers who asked for less motion. A pixel is `size` CSS pixels wide, or what `size` says for this width. */
export function usePixels(size: number | ((width: number) => number), pace: number, paint: Paint) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const latest = useRef({ size, paint });
  latest.current = { size, paint };

  useEffect(() => {
    const element = canvas.current;
    const context = element?.getContext("2d");
    const around = element?.parentElement;
    if (!element || !context || !around) return;
    const calm = matchMedia("(prefers-reduced-motion: reduce)");
    let frame = 0;
    let painted = -Infinity;
    let field: Field | null = null;
    let image: ImageData;
    const render = (now: number, force = false) => {
      if (!force && now - painted < (calm.matches ? 1000 : 1000 / pace - 4)) return;
      const { size, paint } = latest.current;
      const pixel = typeof size === "number" ? size : size(around.clientWidth);
      const [width, height] = [Math.ceil(around.clientWidth / pixel), Math.ceil(around.clientHeight / pixel)];
      if (!width || !height) return;
      painted = now;
      if (field?.width !== width || field.height !== height) {
        field = new Field(width, height);
        element.width = width;
        element.height = height;
        element.style.width = `${width * pixel}px`;
        element.style.height = `${height * pixel}px`;
        image = context.createImageData(width, height);
      }
      field.at.fill(CLEAR);
      paint(field, now / 1000, pixel);
      field.show(context, image);
    };
    const loop = (now: number) => {
      frame = requestAnimationFrame(loop);
      render(now);
    };
    // Paint an immediate first frame so canvases mounted inside expanding drawers/modals never appear blank.
    render(performance.now(), true);
    const sight = new IntersectionObserver((seen) => {
      cancelAnimationFrame(frame);
      if (inSight(seen)) frame = requestAnimationFrame(loop);
    });
    sight.observe(around);
    const resize =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(() => {
            render(performance.now(), true);
          })
        : null;
    resize?.observe(around);
    // Re-kick animation if an ancestor height-clip transition finishes after initial intersection check.
    const settle = setTimeout(() => {
      if (frame === 0 && around.clientWidth > 0 && around.clientHeight > 0) {
        const rect = around.getBoundingClientRect();
        if (rect.bottom > 0 && rect.top < window.innerHeight) {
          render(performance.now(), true);
          frame = requestAnimationFrame(loop);
        }
      }
    }, 280);
    return () => {
      clearTimeout(settle);
      resize?.disconnect();
      sight.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [pace]);

  return canvas;
}
