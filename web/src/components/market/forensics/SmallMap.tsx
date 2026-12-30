"use client";

import { useMemo, useState } from "react";
import type { Picture } from "@/lib/forensics/judge";
import { fitZoom } from "@/lib/forensics/lay";
import { type Aim, type Scene, under } from "@/lib/forensics/paint";
import { useCanvas, useMap, useSize } from "./use-map";

/** The same map in small, without words. A click opens the large one on the wallet that was hit. */
export function SmallMap({ picture, onOpen }: { picture: Picture; onOpen: (wallet: string | null) => void }) {
  const [box, { width, height }] = useSize<HTMLButtonElement>();
  const map = useMap(picture, width, height, false);
  const [over, setOver] = useState<Aim>(null);
  const camera = useMemo(() => (map && width && height ? { x: (map.left + map.right) / 2, y: (map.top + map.bottom) / 2, zoom: fitZoom(map, width, height) } : { x: 0, y: 0, zoom: 0 }), [map, width, height]);
  const scene: Scene | null = map && { picture, map, camera, width, height, font: "", aim: over, group: null, tied: false, shares: null, words: false };
  const canvas = useCanvas(scene);
  const hit = (event: React.MouseEvent) => {
    const at = event.currentTarget.getBoundingClientRect();
    return scene && event.detail !== 0 ? under(scene, event.clientX - at.left, event.clientY - at.top) : null;
  };
  return (
    <button
      ref={box}
      type="button"
      aria-label="Open the bubble map"
      onClick={(event) => {
        const aim = hit(event);
        const id = aim && ("id" in aim ? aim.id : picture.links[aim.link].from);
        onOpen(id && picture.bubbles.some(({ address }) => address === id) ? id : null);
      }}
      onPointerMove={(event) => {
        const at = event.currentTarget.getBoundingClientRect();
        const next = scene && under(scene, event.clientX - at.left, event.clientY - at.top);
        if (JSON.stringify(next) !== JSON.stringify(over)) setOver(next);
      }}
      onPointerLeave={() => setOver(null)}
      className="relative block size-full overflow-hidden"
    >
      <canvas ref={canvas} className="absolute inset-0 size-full" />
    </button>
  );
}
