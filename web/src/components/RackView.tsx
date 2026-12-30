"use client";

import NumberFlow, { type Format } from "@number-flow/react";
import { useEffect, useRef, useState } from "react";
import { elsewhere, pace } from "@/lib/block";
import { capColour, clientName } from "@/lib/clients";
import { useFeed } from "@/lib/feed";
import { count, short, took } from "@/lib/format";
import { Rack, type Seen } from "@/lib/rack";
import { useCanvas } from "@/lib/use-canvas";
import { Note } from "./Note";

const WHOLE: Format = { maximumFractionDigits: 0 };
const TENTHS: Format = { maximumFractionDigits: 1 };

/** Every slot of the chain as it goes by, and what they add up to. */
export function RackView() {
  const { live, past } = useFeed();
  const [seen, setSeen] = useState<Seen | null>(null);
  const rack = useRef<Rack>(null);
  rack.current ??= new Rack(setSeen);
  const note = useRef<HTMLDivElement>(null);
  const canvas = useCanvas((context, width, height, seconds) => rack.current!.paint(context, width, height, seconds));

  useEffect(() => {
    if (live) rack.current!.take(live.at, past, performance.now() / 1000);
  }, [live, past]);

  const point = (event: React.PointerEvent<HTMLCanvasElement>) => {
    const x = event.nativeEvent.offsetX;
    rack.current!.hold = x;
    if (note.current) note.current.style.transform = `translateX(${x}px) translateX(${x > event.currentTarget.clientWidth / 2 ? "calc(-100% - 26px)" : "26px"})`;
  };
  const speed = pace(past);
  const [late, unit] = speed ? took(speed.late) : [];
  const figures: [label: string, value: number | undefined, format?: Format, unit?: string][] = [
    ["blocks in a row, none left out", live?.run[1]],
    ["transactions a second", speed?.transactions, WHOLE],
    ["signatures verified a second", speed?.signatures, WHOLE],
    ["from made to verified", late, TENTHS, unit],
  ];

  return (
    <div>
      <div className="relative">
        <canvas
          ref={canvas}
          className="block h-[272px] w-full cursor-pointer touch-pan-y [mask-image:linear-gradient(90deg,transparent,#000_5%)]"
          role="img"
          aria-label="Every slot of the chain as a tube that fills with the shreds of its block"
          onPointerMove={point}
          onPointerDown={point}
          onPointerLeave={() => void (rack.current!.hold = null)}
          onClick={(event) => {
            const row = rack.current!.row(event.nativeEvent.offsetX);
            if (row) open(elsewhere("block", row[0]), "_blank", "noopener");
          }}
        />
        <div ref={note} className="pointer-events-none absolute left-0 top-7 z-10">{seen && (seen.row || seen.gap) && <Tube seen={seen} />}</div>
      </div>
      <dl className="mt-5 grid grid-cols-2 gap-px border-t border-white/10 bg-white/10 lg:grid-cols-4">
        {figures.map(([label, value, format, unit]) => (
          <div key={label} className="bg-panel px-5 py-4 sm:px-7 sm:py-5">
            <dd className="figures text-[clamp(1.6rem,2.5vw,2.1rem)]">{value === undefined ? "…" : <NumberFlow value={value} format={format} suffix={unit} locales="en-US" />}</dd>
            <dt className="mt-2 text-[16px] leading-tight text-white/70">{label}</dt>
          </div>
        ))}
      </dl>
    </div>
  );
}

function Tube({ seen: { slot, row, gap } }: { seen: Seen }) {
  if (!row) return <Note title={count(slot)}><p className="text-white/70">{gap === "empty" ? "Its leader made no block" : "Not read"}</p></Note>;
  const [, , [, name, client], shreds, transactions, signatures, , late] = row;
  return (
    <Note title={count(slot)}>
      <p className="mt-0.5 flex items-center gap-2 text-white/80">
        <span className="size-3" style={{ background: capColour(client) }} /> {short(name, 4)}, {clientName(client)}
      </p>
      <p className="mt-1.5 text-white/80">{count(shreds)} shreds, {count(transactions)} transactions</p>
      <p className="text-white/80">{count(signatures)} signatures, all of them good</p>
      <p className="mt-1.5 text-white/60">Verified {took(late).join("")} after it was made</p>
    </Note>
  );
}
