"use client";

import { type RefObject, useEffect, useRef } from "react";
import type { Bank } from "@/lib/bank-types";
import { usePixels } from "@/lib/use-pixels";
import { BAG, type Box, Circuit } from "./circuit";
import { coins } from "./figures";

type Spot = RefObject<HTMLElement | null>;

/** The vein, the heart and the bag, drawn across the cards. `vein` and `room` are the places the page keeps free. */
export function CircuitView({ bank, vein, room }: { bank: Bank | null; vein: Spot; room: Spot }) {
  const circuit = useRef<Circuit | null>(null);
  const newest = bank?.buys[0]?.[0];
  const known = useRef<string | undefined>(undefined);

  const canvas = usePixels((width) => (width < 640 ? 3 : 4), 20, (field, seconds, size) => {
    if (!vein.current || !room.current) return;
    const frame = canvas.current!.getBoundingClientRect();
    const box = (element: HTMLElement): Box => {
      const { left, top, right, bottom } = element.getBoundingClientRect();
      const [x0, y0, x1, y1] = [left - frame.left, top - frame.top, right - frame.left, bottom - frame.top].map((at) => Math.round(at / size));
      return { left: x0, top: y0, right: x1, bottom: y1 };
    };
    circuit.current ??= new Circuit();
    circuit.current.fill(bank?.bought ?? 0, Boolean(bank?.coin));
    circuit.current.paint(field, { vein: box(vein.current), room: box(room.current) }, seconds, matchMedia("(prefers-reduced-motion: reduce)").matches);
  });

  useEffect(() => {
    if (known.current && newest && newest !== known.current) circuit.current?.rush();
    known.current = newest ?? known.current;
  }, [newest]);

  const label = `Creator fees run through a heart into a blood bag. ${bank ? `${coins(bank.bought)} coins are in, a full bag holds ${coins(BAG)}.` : ""}`;
  return <canvas ref={canvas} className="pointer-events-none absolute left-0 top-0 z-10 [image-rendering:pixelated]" role="img" aria-label={label} />;
}
