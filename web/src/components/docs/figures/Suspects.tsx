"use client";

import { useEffect, useRef } from "react";
import { useFeed } from "@/lib/feed";
import { clientName } from "@/lib/clients";
import { count, short } from "@/lib/format";
import { useWidth } from "@/lib/docs/use-width";

/** Every node as a dot. The leader of the last block that passed is white, those that led while the page was open are
 *  pale, and those that take in blocks, so that they may lead, are red. */
export function Suspects() {
  const { live, nodes, past } = useFeed();
  const [box, width] = useWidth<HTMLDivElement>();
  const canvas = useRef<HTMLCanvasElement>(null);
  const last = live?.blocks.at(-1);
  const leader = last && nodes.find((row) => row[0] === last[2][0]);
  const able = nodes.reduce((sum, row) => sum + row[5], 0);

  useEffect(() => {
    const context = canvas.current?.getContext("2d");
    if (!canvas.current || !context || !width || !nodes.length) return;
    const pitch = width >= 560 ? 9 : 6.6;
    const columns = Math.floor(width / pitch);
    const step = width / columns;
    const height = Math.ceil(nodes.length / columns) * step;
    const scale = Math.min(devicePixelRatio || 1, 2);
    canvas.current.width = Math.round(width * scale);
    canvas.current.height = Math.round(height * scale);
    canvas.current.style.height = `${height}px`;
    context.scale(scale, scale);
    const dot = (i: number, r: number, colour: string) => {
      context.fillStyle = colour;
      context.beginPath();
      context.arc(((i % columns) + 0.5) * step, (Math.floor(i / columns) + 0.5) * step, r, 0, 2 * Math.PI);
      context.fill();
    };
    const led = new Set(past.map((block) => block[2][0]));
    let white = -1;
    nodes.forEach((row, i) => {
      if (leader && row[0] === leader[0]) white = i;
      else dot(i, step * 0.33, led.has(row[0]) ? "#ffc9a8" : row[5] ? "#d3202b" : "#2e2e33");
    });
    if (white >= 0) {
      dot(white, step * 0.95, "#0b0b0c");
      dot(white, step * 0.72, "#ffffff");
    }
  }, [nodes, past, leader?.[0], width]);

  return (
    <figure aria-label="Every node of the network as a dot. Those that take in blocks and so may lead are red, the leader of the last block is white." className="card overflow-hidden">
      <div className="p-4 sm:p-6">
        <p className="mb-5 min-h-[56px] text-[18px] leading-[1.5]">
          {last && leader ? (
            <>
              Slot <span className="figures">{count(last[0])}</span> was made by{" "}
              <span className="font-mono text-[17px] text-accent">{short(last[2][1], 4)}</span>, with {clientName(leader[2])} {leader[3]}.{" "}
              <b className="font-semibold text-white">{count(able)} of {count(nodes.length)} nodes</b> may lead.
            </>
          ) : (
            "Waiting for the next block that passes."
          )}
        </p>
        <div ref={box} className="min-h-[420px]">
          <canvas ref={canvas} className="block w-full" />
        </div>
        <ul className="mt-5 flex flex-wrap gap-x-6 gap-y-2 text-[16px] text-white/80">
          {[["#ffffff", "the leader"], ["#ffc9a8", "led before, so tried first"], ["#d3202b", "takes in blocks"], ["#2e2e33", "does not"]].map(([colour, name]) => (
            <li key={name} className="flex items-center gap-2.5">
              <span className="size-3.5 rounded-full ring-1 ring-white/20" style={{ background: colour }} /> {name}
            </li>
          ))}
        </ul>
      </div>
      <figcaption className="border-t border-white/10 px-4 py-4 text-[16px] leading-relaxed text-white/65 sm:px-6">
        Live, since you opened the page. A new leader comes every four slots.
      </figcaption>
    </figure>
  );
}
