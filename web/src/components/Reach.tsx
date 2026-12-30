"use client";

import { useMemo, useRef } from "react";
import { useFeed } from "@/lib/feed";
import { count } from "@/lib/format";
import { Figures } from "./Figures";
import { INK } from "@/lib/pixels";
import { useCanvas } from "@/lib/use-canvas";

/** Marks of the axis, in milliseconds: the first set when the closest nodes answer in under ten, the second when none does. */
const NEXT_DOOR = [0.1, 0.2, 0.5, 1, 2, 5, 10, 20, 50, 100, 200];
const ABROAD = [10, 20, 30, 40, 50, 60, 80, 100, 150, 200, 300];
/** Everything slower shares a block at the end of the axis. */
const FAR = 400;
/** Nodes that may be quicker than the start of the axis. */
const FEW = 10;
/** Pixels at the end of the axis for everything slower than the last mark. */
const SLOW = 74;
/** Pixels under the pile, for the axis. */
const FOOT = 46;
/** Pixels around the pointer that are counted together. */
const GRASP = 14;

type Dot = { id: number; x: number; y: number; ms: number };
type Pile = { dots: Dot[]; size: number; near: number; marks: number[]; of: unknown; width: number; height: number };

/** Where a round trip sits between the two ends of the axis, 0 to 1. Equal ratios are equally far apart. */
const along = (ms: number, near: number) => Math.log(Math.min(Math.max(ms, near), FAR) / near) / Math.log(FAR / near);

/** The node sends round trips as 0.34, 3.4 and 34. This is the step between two neighbours of `ms`. */
const grain = (ms: number) => (ms >= 10 ? 1 : ms >= 1 ? 0.1 : 0.01);

/**
 * Gives every spot (0 to 1) a column and a row. A full column hands dots to the ones beside it, two away at most, so
 * that one crowded city does not decide how small every dot is. `null` when they do not fit.
 */
function seat(spots: number[], columns: number, rows: number): [column: number, row: number][] | null {
  const filled = new Array<number>(columns).fill(0);
  const seats: [number, number][] = [];
  const standing: [index: number, column: number][] = [];
  spots.forEach((spot, i) => {
    const column = Math.min(Math.floor(spot * columns), columns - 1);
    if (filled[column] < rows) seats[i] = [column, filled[column]++];
    else standing.push([i, column]);
  });
  for (const [i, column] of standing) {
    const beside = [1, -1, 2, -2].map((step) => column + step).filter((other) => filled[other] < rows);
    if (!beside.length) return null;
    seats[i] = [beside[0], filled[beside[0]]++];
  }
  return seats;
}

/** Stacks one dot for each node, as large as they fit. */
function stack(answered: (readonly [id: number, ms: number])[], width: number, height: number): Pile {
  // The axis starts at the last mark that hardly any node is quicker than; those few stand on it.
  const quicker = (mark: number) => answered.filter(([, ms]) => ms < mark).length;
  const marks = quicker(ABROAD[0]) > FEW ? NEXT_DOOR : ABROAD;
  const near = marks.findLast((mark) => quicker(mark) <= FEW) ?? marks[0];
  // The share only spreads the nodes of one step evenly over that step.
  const spots = answered.map(([id, ms]) => {
    const share = (id * 0.618034) % 1;
    return ms < FAR ? along(ms + share * grain(ms), near) * (1 - SLOW / width) : 1 - (share * SLOW) / width;
  });
  let size = 11.25;
  let seats: ReturnType<typeof seat> = null;
  while (!seats && size > 1) {
    size -= 0.25;
    seats = seat(spots, Math.floor(width / size), Math.floor((height - FOOT - 44) / size));
  }
  const pitch = width / Math.floor(width / size);
  const dots = (seats ?? []).map(([column, row], i) => ({ id: answered[i][0], ms: answered[i][1], x: (column + 0.5) * pitch, y: height - FOOT - size * (row + 0.5) }));
  return { dots, size: Math.max(Math.floor(size * 0.86), 1), near, marks, of: answered, width, height };
}

export function Reach() {
  const { live, nodes } = useFeed();
  const flashes = useRef(new Map<number, number>());
  const at = useRef(0);
  const pointer = useRef<number | null>(null);
  const pile = useRef<Pile | null>(null);

  const answered = useMemo(() => nodes.filter((row) => row[4] > 0).map((row) => [row[0], row[4]] as const).sort((a, b) => a[0] - b[0]), [nodes]);

  if (live && live.at !== at.current && typeof performance !== "undefined") {
    at.current = live.at;
    const now = performance.now() / 1000;
    live.beats.forEach(([id], i) => flashes.current.set(id, now + i / live.beats.length));
  }

  const canvas = useCanvas((context, width, height, seconds) => {
    if (!answered.length) return;
    if (pile.current?.of !== answered || pile.current.width !== width || pile.current.height !== height) pile.current = stack(answered, width, height);
    const { dots, size, near, marks } = pile.current;
    const under = pointer.current;
    const held: Dot[] = [];
    const bright: [Dot, number][] = [];

    const fill = (list: Dot[], colour: string) => {
      context.fillStyle = colour;
      for (const { x, y } of list) context.fillRect(Math.round(x - size / 2), Math.round(y - size / 2), size, size);
    };
    fill(dots.filter((dot) => {
      const since = seconds - (flashes.current.get(dot.id) ?? -99);
      if (since >= 0 && since < 1.2) bright.push([dot, 1 - since / 1.2]);
      if (under === null || Math.abs(dot.x - under) > GRASP) return true;
      held.push(dot);
      return false;
    }), INK[7]);
    fill(held, INK[10]);
    // An answer lights its node up; the pixel grows and cools down again.
    for (const [{ x, y }, heat] of bright) {
      const wide = size + 2 * Math.round(heat * 2.4);
      context.fillStyle = INK[9 + Math.round(heat * 4)];
      context.fillRect(Math.round(x - size / 2) - (wide - size) / 2, Math.round(y - size / 2) - (wide - size) / 2, wide, wide);
    }

    const floor = height - FOOT + 6.5;
    context.strokeStyle = "rgba(255,255,255,0.2)";
    context.beginPath();
    context.moveTo(0, floor);
    context.lineTo(width, floor);
    context.stroke();
    context.font = `18px ${getComputedStyle(context.canvas).fontFamily}`;
    context.fillStyle = "rgba(255,255,255,0.75)";
    const last = `${FAR}+ ms`;
    const end = width - context.measureText(last).width - 14;
    let free = 0;
    for (const mark of marks) {
      if (mark < near) continue;
      const x = along(mark, near) * (width - SLOW);
      const text = mark === near ? `${mark} ms` : `${mark}`;
      const wide = context.measureText(text).width;
      const left = mark === near ? 0 : x - wide / 2;
      if (left < free || left + wide > end) continue;
      context.textAlign = "left";
      context.fillText(text, left, height - 12);
      free = left + wide + 28;
    }
    context.textAlign = "right";
    context.fillText(last, width, height - 12);

    if (held.length) {
      const [from, to] = [Math.min(...held.map((dot) => dot.ms)), Math.max(...held.map((dot) => dot.ms))];
      const nodes = held.length === 1 ? "1 node" : `${count(held.length)} nodes`;
      const text = from === to ? `${nodes} at ${from} ms` : `${nodes} at ${from} to ${to} ms`;
      const half = context.measureText(text).width / 2;
      const x = Math.min(Math.max(under!, half), width - half);
      const top = dots.reduce((y, dot) => (Math.abs(dot.x - x) < half + 6 ? Math.min(y, dot.y) : y), height);
      context.fillStyle = "#ffffff";
      context.textAlign = "center";
      context.fillText(text, x, top - 18);
    }
  });

  const trips = useMemo(() => answered.map(([, ms]) => ms).sort((a, b) => a - b), [answered]);
  const figure = (value: string) => (trips.length ? value : "…");
  return (
    <>
      <section className="card p-5 sm:p-9">
        <canvas
          ref={canvas}
          className="h-[540px] w-full"
          onPointerMove={(event) => void (pointer.current = event.nativeEvent.offsetX)}
          onPointerLeave={() => void (pointer.current = null)}
          role="img"
          aria-label={`Round trips of ${count(answered.length)} nodes`}
        />
      </section>
      <Figures
        items={[
          [figure(count(trips.length)), "nodes answered"],
          [figure(`${Math.round(trips[trips.length >> 1])} ms`), "to half of them"],
          [figure(count(trips.filter((ms) => ms < 10).length)), "within 10 ms"],
        ]}
      />
    </>
  );
}
