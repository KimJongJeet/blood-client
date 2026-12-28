"use client";

import { useEffect, useRef } from "react";
import { tally } from "@/lib/block";
import type { Block } from "@/lib/feed-types";
import { count } from "@/lib/format";
import { useCanvas } from "@/lib/use-canvas";
import { SHAPE, Vessel } from "@/lib/vessel";

/** The glass the block on the table collects in. */
export function VesselView({ block, className }: { block: Block | null; className?: string }) {
  const vessel = useRef<Vessel>(null);
  vessel.current ??= new Vessel();
  const canvas = useCanvas((context, width, height, seconds) => vessel.current!.paint(context, width, height, seconds));

  useEffect(() => {
    if (block) vessel.current!.pour(block, performance.now() / 1000, matchMedia("(prefers-reduced-motion: reduce)").matches);
  }, [block]);

  const { shreds, all } = tally(block);
  return <canvas ref={canvas} className={className} style={{ aspectRatio: SHAPE }} role="img" aria-label={`${count(shreds)} of ${count(all)} shreds of the block are in`} />;
}
