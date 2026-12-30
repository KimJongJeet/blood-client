"use client";

import { useMemo, useRef, useState } from "react";
import { clientName } from "@/lib/clients";
import { useFeed } from "@/lib/feed";
import { count, short } from "@/lib/format";
import { Mast } from "@/lib/mast";
import { Figures } from "./Figures";
import { Note } from "./Note";
import { Panorama } from "./Panorama";
import { Pile } from "./reach/Pile";

/** How far our node reaches: every node that answers as a light around our mast, and how long the way to them is. */
export function Reach() {
  const { live, nodes } = useFeed();
  const mast = useRef<Mast>(null);
  mast.current ??= new Mast();
  const heard = useRef(0);
  const [on, setOn] = useState<ReturnType<Mast["at"]>>(null);

  mast.current.know(nodes);
  if (live && live.at !== heard.current && typeof performance !== "undefined") {
    heard.current = live.at;
    mast.current.hear(live.beats, performance.now() / 1000);
  }

  const answered = useMemo(() => nodes.filter((row) => row[4] > 0).map((row) => [row[0], row[4]] as const).sort((a, b) => a[0] - b[0]), [nodes]);
  const trips = useMemo(() => answered.map(([, ms]) => ms).sort((a, b) => a - b), [answered]);
  const figure = (value: string) => (trips.length ? value : "…");

  const point = ({ currentTarget, clientX, clientY }: React.PointerEvent<HTMLElement>) => {
    const { left, top, width } = currentTarget.getBoundingClientRect();
    const size = width / mast.current!.wide;
    setOn(mast.current!.at((clientX - left) / size, (clientY - top) / size));
  };

  return (
    <main className="wrap pt-6 sm:pt-7">
      <div className="@container relative" onPointerMove={point} onPointerDown={point} onPointerLeave={() => setOn(mast.current!.leave())}>
        <Panorama title="Reach" lead="Every light is a node. It flares when it answers." show={mast.current} high="lg:min-h-[640px]" />
        {on && (
          <div className="pointer-events-none absolute z-10" style={{ left: `${(on.x / mast.current.wide) * 100}%`, top: `calc(${on.y} * 100cqw / ${mast.current.wide})`, transform: `translate(${on.x > mast.current.wide / 2 ? "calc(-100% - 14px)" : "14px"}, -50%)` }}>
            <Note title={`${on.node[4]} ms`}>
              <p className="text-white/80">{short(on.node[1], 4)}, {clientName(on.node[2])}</p>
            </Note>
          </div>
        )}
      </div>
      <Figures
        items={[
          [figure(count(trips.length)), "nodes answered"],
          [figure(`${Math.round(trips[trips.length >> 1])} ms`), "to half of them"],
          [figure(count(trips.filter((ms) => ms < 10).length)), "within 10 ms"],
        ]}
      />
      <Pile live={live} answered={answered} />
    </main>
  );
}
