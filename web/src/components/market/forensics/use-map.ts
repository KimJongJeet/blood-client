"use client";

import { type RefObject, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Picture } from "@/lib/forensics/judge";
import { keep, lay, type Map2D, type Spot } from "@/lib/forensics/lay";
import { type Camera, paint, type Scene } from "@/lib/forensics/paint";

/** The size of an element in pixels of the screen, 0 until it is known. */
export function useSize<T extends HTMLElement>(): [RefObject<T | null>, { width: number; height: number }] {
  const node = useRef<T>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  useLayoutEffect(() => {
    const here = node.current;
    if (!here) return;
    const measure = () => setSize((had) => (had.width === here.clientWidth && had.height === here.clientHeight ? had : { width: here.clientWidth, height: here.clientHeight }));
    measure();
    const watcher = new ResizeObserver(measure);
    watcher.observe(here);
    return () => watcher.disconnect();
  }, []);
  return [node, size];
}

/** Sizes in steps, so that a window that is being pulled does not move everybody all the time. */
const step = (n: number) => 1.15 ** Math.round(Math.log(Math.max(n, 40)) / Math.log(1.15));

/** Where everybody stands. After a few more trades they all stay where they are. */
export function useMap(picture: Picture, width: number, height: number, words: boolean): Map2D | null {
  const before = useRef<{ map: Map2D; shape: string } | null>(null);
  const [wide, high] = [width ? step(width) : 0, height ? step(height) : 0];
  const map = useMemo(() => {
    if (!wide || !high) return null;
    const shape = `${picture.mint} ${wide} ${high} ${words}`;
    const map = (before.current?.shape === shape && keep(before.current.map, picture, wide / high)) || lay(picture, wide, high, words);
    before.current = { map, shape };
    return map;
  }, [picture, wide, high, words]);
  return useGlide(map);
}

const GLIDE_MS = 320;
const isStill = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

/** Runs `each` for a while with a number from 0 to 1. A page behind another one draws no frames, so there it is done at once. */
export function run(ms: number, each: (share: number) => void): () => void {
  const began = performance.now();
  let frame = 0;
  const next = () => {
    const share = Math.min((performance.now() - began) / ms, 1);
    each(share);
    if (share < 1) frame = requestAnimationFrame(next);
  };
  frame = requestAnimationFrame(next);
  const end = setTimeout(() => (cancelAnimationFrame(frame), each(1)), ms + 80);
  return () => (cancelAnimationFrame(frame), clearTimeout(end));
}
export const ease = (share: number) => 1 - (1 - share) ** 3;

/** Whoever has a new place goes there instead of jumping. */
function useGlide(map: Map2D | null): Map2D | null {
  const [shown, setShown] = useState(map);
  const last = useRef(map);
  useLayoutEffect(() => {
    const from = last.current;
    if (!map || !from || from.islands !== map.islands || isStill()) {
      last.current = map;
      setShown(map);
      return;
    }
    return run(GLIDE_MS, (share) => {
      const t = ease(share);
      const between = (a: number, b: number) => a + (b - a) * t;
      const spots = new Map<string, Spot>();
      for (const [id, to] of map.spots) {
        const had = from.spots.get(id);
        spots.set(id, had && t < 1 ? { x: between(had.x, to.x), y: between(had.y, to.y), r: between(had.r, to.r) } : t < 1 ? { ...to, r: to.r * t } : to);
      }
      last.current = t < 1 ? { ...map, spots, left: between(from.left, map.left), right: between(from.right, map.right), top: between(from.top, map.top), bottom: between(from.bottom, map.bottom) } : map;
      setShown(last.current);
    });
  }, [map]);
  // The first one is there at once.
  return shown && map ? shown : map;
}

/** The camera flies to a new place. What the hand moves is there at once. */
export function useFlight(to: Camera, byHand: boolean): Camera {
  const [at, setAt] = useState(to);
  const shown = useRef(to);
  useLayoutEffect(() => {
    const from = shown.current;
    if (byHand || !from.zoom || isStill() || (from.x === to.x && from.y === to.y && from.zoom === to.zoom)) {
      shown.current = to;
      setAt(to);
      return;
    }
    return run(260, (share) => {
      const t = ease(share);
      shown.current = share === 1 ? to : { x: from.x + (to.x - from.x) * t, y: from.y + (to.y - from.y) * t, zoom: from.zoom * (to.zoom / from.zoom) ** t };
      setAt(shown.current);
    });
  }, [to, byHand]);
  return byHand ? to : at;
}

/** Draws the scene whenever something in it has changed. */
export function useCanvas(scene: Scene | null): RefObject<HTMLCanvasElement | null> {
  const canvas = useRef<HTMLCanvasElement>(null);
  useLayoutEffect(() => {
    const node = canvas.current;
    const ctx = node?.getContext("2d");
    if (!node || !ctx || !scene?.width || !scene.height || !scene.camera.zoom) return;
    const dots = Math.min(window.devicePixelRatio || 1, 2);
    const [wide, high] = [Math.round(scene.width * dots), Math.round(scene.height * dots)];
    if (node.width !== wide || node.height !== high) [node.width, node.height] = [wide, high];
    ctx.setTransform(dots, 0, 0, dots, 0, 0);
    try {
      paint(ctx, { ...scene, font: getComputedStyle(node).fontFamily });
    } catch (error) {
      // A map that cannot be drawn must not take the page of the coin with it.
      console.error("The map could not be drawn:", error);
    }
  });
  // The letters of the page may come later than the map.
  const [, again] = useState(0);
  useEffect(() => void document.fonts?.ready.then(() => again(1)), []);
  return canvas;
}
