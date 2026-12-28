"use client";

import { useState } from "react";
import { FILL_NS, PULL_EVERY, seconds, TICKS } from "@/lib/docs/facts";
import { Press } from "../Controls";

type Lane = { name: string; colour: string; each: (tick: number) => number; most: number };

/** One second in twenty ticks: what gossip sends in each, a dot for every packet. */
export function Second() {
  const [settled, setSettled] = useState(false);
  const lanes: Lane[] = [
    { name: "Pull requests", colour: "#ff3f47", most: 1, each: (tick) => (!settled || tick % PULL_EVERY === PULL_EVERY - 1 ? 1 : 0) },
    { name: "Pings", colour: "#f5f5f5", most: 2, each: () => 2 },
  ];
  return (
    <figure aria-label="What the node sends to gossip in each of the twenty ticks of a second" className="card overflow-hidden p-4 sm:p-6">
      <div className="mb-6 flex flex-wrap gap-2.5">
        <Press on={!settled} onClick={() => setSettled(false)}>First {seconds(FILL_NS)} seconds</Press>
        <Press on={settled} onClick={() => setSettled(true)}>From then on</Press>
      </div>
      <div className="grid gap-6">
        {lanes.map((lane) => {
          const sum = Array.from({ length: TICKS }, (_, tick) => lane.each(tick)).reduce((a, b) => a + b, 0);
          return (
            <div key={lane.name}>
              <div className="mb-3 flex items-baseline justify-between gap-4">
                <span className="text-[17px] text-white/80">{lane.name}</span>
                <span className="figures whitespace-nowrap text-[26px]">{sum} a second</span>
              </div>
              <div className="grid gap-[3px] sm:gap-1.5" style={{ gridTemplateColumns: `repeat(${TICKS}, minmax(0, 1fr))` }}>
                {Array.from({ length: TICKS }, (_, tick) => (
                  <span key={tick} className="grid justify-items-center gap-1 rounded-[6px] bg-white/[0.05] py-1.5">
                    {Array.from({ length: lane.most }, (_, k) => (
                      <span key={k} className="size-[9px] rounded-full transition-colors duration-300 sm:size-3" style={{ background: k < lane.each(tick) ? lane.colour : "rgb(255 255 255 / 0.12)" }} />
                    ))}
                  </span>
                ))}
              </div>
            </div>
          );
        })}
      </div>
      <div className="mt-3 flex justify-between text-[16px] text-white/60">
        <span>0 ms</span>
        <span>one column is 50 ms</span>
        <span>1 s</span>
      </div>
    </figure>
  );
}
