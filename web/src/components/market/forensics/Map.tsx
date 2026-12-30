"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import type { Picture } from "@/lib/forensics/judge";
import { fitZoom, type Map2D } from "@/lib/forensics/lay";
import { type Aim, type Camera, type Scene, seen, under } from "@/lib/forensics/paint";
import { Says } from "./Says";
import { useCanvas, useFlight, useMap, useSize } from "./use-map";

// The map itself: a canvas that one can move, enlarge and point at.

const [CLOSEST, FARTHEST] = [16, 0.6];

type Props = {
  picture: Picture;
  symbol: string;
  /** The group that is looked at, and what was clicked. */
  group: string | null;
  pinned: Aim;
  onPin: (aim: Aim) => void;
  tied: boolean;
  shares: ReadonlyMap<string, number> | null;
  onRow?: (wallet: string) => void;
};

const same = (a: Aim, b: Aim) => a === b || (a !== null && b !== null && ("id" in a ? "id" in b && a.id === b.id : "link" in b && a.link === b.link));
const NOWHERE: Camera = { x: 0, y: 0, zoom: 0 };

/** What of the map these take up, with the ground around them. */
function around(map: Map2D, ids: Iterable<string>, tags: Iterable<string>): Pick<Map2D, "left" | "right" | "top" | "bottom"> | null {
  let [left, top, right, bottom] = [Infinity, Infinity, -Infinity, -Infinity];
  const holds = ({ x, y }: { x: number; y: number }, r: number) => ((left = Math.min(left, x - r)), (right = Math.max(right, x + r)), (top = Math.min(top, y - r)), (bottom = Math.max(bottom, y + r)));
  for (const id of ids) if (map.spots.has(id)) holds(map.spots.get(id)!, map.spots.get(id)!.r + map.shore);
  for (const id of tags) if (map.tags.has(id)) holds(map.tags.get(id)!, map.pixel * 10);
  return left < right ? { left, top, right, bottom } : null;
}

export function BubbleMap({ picture, symbol, group, pinned, onPin, tied, shares, onRow }: Props) {
  const [box, { width, height }] = useSize<HTMLDivElement>();
  const map = useMap(picture, width, height, true);
  const [moved, setMoved] = useState<Camera | null>(null);
  const [over, setOver] = useState<Aim>(null);

  // What fills the window by itself: everybody, those who are tied, or the group that is looked at.
  const [fitted, whole] = useMemo((): [Camera, number] => {
    if (!map || !width || !height) return [NOWHERE, 1];
    const looked = picture.groups.filter(({ id }) => (group ? id === group : tied));
    const part = (looked.length && around(map, looked.flatMap(({ wallets }) => wallets), looked.map(({ id }) => id))) || map;
    const all = fitZoom(map, width, height);
    return [{ x: (part.left + part.right) / 2, y: (part.top + part.bottom) / 2, zoom: Math.min(fitZoom(part, width, height), group ? all * 2.6 : all * CLOSEST) }, all];
  }, [map, picture, group, tied, width, height]);
  const camera = useFlight(moved ?? fitted, moved !== null);

  // biome-ignore lint/correctness/useExhaustiveDependencies: a new part of the map is a new look at it.
  useEffect(() => setMoved(null), [group, tied, picture.mint, width > 0]);

  const aim = pinned ?? over;
  const scene: Scene | null = map && { picture, map, camera, width, height, font: "", aim, group, tied, shares, words: true };
  const canvas = useCanvas(scene);
  const latest = useRef({ camera, width, height, whole });
  latest.current = { camera, width, height, whole };

  // Whoever is looked for from outside comes into view.
  const target = pinned && "id" in pinned ? pinned.id : null;
  // biome-ignore lint/correctness/useExhaustiveDependencies: only a new target moves the map, not the map itself.
  useEffect(() => {
    const spot = target && map?.spots.get(target);
    if (!spot || !scene) return;
    const { x, y } = seen(scene, spot);
    if (x < 0 || y < 0 || x > width || y > height) setMoved({ ...latest.current.camera, x: spot.x, y: spot.y });
  }, [target]);

  // The page under the map must not move while one turns the wheel over it.
  useEffect(() => {
    const node = canvas.current;
    if (!node) return;
    const turn = (event: WheelEvent) => {
      event.preventDefault();
      const at = node.getBoundingClientRect();
      setMoved(closer(latest.current, event.clientX - at.left, event.clientY - at.top, Math.exp(-event.deltaY * (event.deltaMode ? 0.05 : 0.0016))));
    };
    node.addEventListener("wheel", turn, { passive: false });
    return () => node.removeEventListener("wheel", turn);
  }, [canvas]);

  const fingers = useRef(new Map<number, { x: number; y: number }>());
  const drag = useRef({ far: 0, wide: 0 });
  const place = (event: React.PointerEvent) => {
    const at = event.currentTarget.getBoundingClientRect();
    return { x: event.clientX - at.left, y: event.clientY - at.top };
  };
  const down = (event: React.PointerEvent) => {
    if (event.button) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    fingers.current.set(event.pointerId, place(event));
    drag.current = { far: 0, wide: 0 };
  };
  const move = (event: React.PointerEvent) => {
    const now = place(event);
    const before = fingers.current.get(event.pointerId);
    if (!before) {
      const next = scene && under(scene, now.x, now.y);
      if (!same(next, over)) setOver(next);
      return;
    }
    fingers.current.set(event.pointerId, now);
    drag.current.far += Math.hypot(now.x - before.x, now.y - before.y);
    const [a, b] = [...fingers.current.values()];
    if (b) {
      const wide = Math.hypot(a.x - b.x, a.y - b.y);
      if (drag.current.wide) setMoved(closer(latest.current, (a.x + b.x) / 2, (a.y + b.y) / 2, wide / drag.current.wide));
      drag.current.wide = wide;
    } else if (drag.current.far > 4) {
      setMoved({ x: camera.x - (now.x - before.x) / camera.zoom, y: camera.y - (now.y - before.y) / camera.zoom, zoom: camera.zoom });
    }
  };
  const up = (event: React.PointerEvent) => {
    const at = fingers.current.get(event.pointerId);
    fingers.current.delete(event.pointerId);
    drag.current.wide = 0;
    if (!at || !scene || drag.current.far > 4 || event.type === "pointercancel") return;
    const next = under(scene, at.x, at.y);
    onPin(same(next, pinned) ? null : next);
  };

  return (
    <div ref={box} className="relative min-h-0 min-w-0 flex-1 overflow-hidden">
      <canvas
        ref={canvas}
        role="img"
        aria-label={`${picture.bubbles.length} holders and what ties them to one another`}
        onPointerDown={down}
        onPointerMove={move}
        onPointerUp={up}
        onPointerCancel={up}
        onPointerLeave={() => setOver(null)}
        className={`absolute inset-0 size-full ${moved ? "touch-none" : "touch-pan-y"} ${over ? "cursor-pointer" : "cursor-grab active:cursor-grabbing"}`}
      />
      {scene && aim && <Says aim={aim} picture={picture} symbol={symbol} at={spotOf(scene, aim)} width={width} height={height} pinned={pinned !== null} onClose={() => onPin(null)} onRow={onRow} />}
    </div>
  );
}

/** Where on the window the thing is that is spoken about. */
function spotOf(scene: Scene, aim: NonNullable<Aim>) {
  if ("id" in aim) {
    const spot = scene.map.spots.get(aim.id);
    return spot ? seen(scene, spot) : null;
  }
  const link = scene.picture.links[aim.link];
  const [a, b] = [scene.map.spots.get(link?.from), scene.map.spots.get(link?.to)];
  if (!a || !b) return null;
  const [p, q] = [seen(scene, a), seen(scene, b)];
  return { x: (p.x + q.x) / 2, y: (p.y + q.y) / 2, r: 4 };
}

/** The camera after a turn of the wheel: what is under the pointer stays there. */
function closer({ camera, width, height, whole }: { camera: Camera; width: number; height: number; whole: number }, x: number, y: number, by: number): Camera {
  const zoom = Math.min(Math.max(camera.zoom * by, whole * FARTHEST), whole * CLOSEST);
  const [dx, dy] = [x - width / 2, y - height / 2];
  return { x: camera.x + dx / camera.zoom - dx / zoom, y: camera.y + dy / camera.zoom - dy / zoom, zoom };
}
