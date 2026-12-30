"use client";

import { Pause, Play } from "@phosphor-icons/react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { Picture } from "@/lib/forensics/judge";
import { bandsOf, marksOf, momentSays, type Past } from "@/lib/forensics/time";
import { run, useSize } from "./use-map";

/** From the launch to now it takes so long. */
const PLAY_MS = 12_000;
/** The picture on the strip is so high, and drawn at so many places. */
const [HIGH, PLACES] = [24, 140];

/** The way from the launch to now under the map: how much each group had, and a handle to pull. `place` goes from 0 to 1. */
export function Replay({ picture, past, place, onPlace }: { picture: Picture; past: Past; place: number; onPlace: (place: number) => void }) {
  const [box, { width }] = useSize<HTMLDivElement>();
  const [playing, setPlaying] = useState(true);
  const from = useRef(place);
  from.current = place;
  // biome-ignore lint/correctness/useExhaustiveDependencies: it starts where the handle stands, and moving that must not start it again.
  useEffect(() => {
    if (!playing) return;
    const start = from.current >= 1 ? 0 : from.current;
    return run(PLAY_MS * (1 - start), (share) => {
      onPlace(share >= 1 ? 1 : start + (1 - start) * share);
      if (share >= 1) setPlaying(false);
    });
  }, [playing]);

  const bands = useMemo(() => {
    const all = bandsOf(past, picture.groups, PLACES);
    const most = Math.max(...Array.from({ length: PLACES }, (_, i) => all.reduce((sum, one) => sum + one[i], 0)), 0.01);
    const below = new Array<number>(PLACES).fill(0);
    return all.map((shares, j) => {
      const point = (i: number, share: number) => `${((i / (PLACES - 1)) * 100).toFixed(2)},${(HIGH - (share / most) * HIGH).toFixed(2)}`;
      const base = below.map((share, i) => point(i, share)).reverse();
      const top = shares.map((share, i) => point(i, (below[i] += share)));
      return { id: picture.groups[j].id, colour: picture.groups[j].colour, points: [...top, ...base].join(" ") };
    });
  }, [past, picture.groups]);
  const says = momentSays(past, place, picture.at);

  return (
    <div className="flex h-[46px] shrink-0 items-center gap-2.5 border-t border-white/10 px-2.5">
      <button type="button" onClick={() => setPlaying(!playing)} aria-label={playing ? "Pause" : "Play"} className="grid size-[30px] shrink-0 place-items-center rounded-full border border-white/20 text-white transition-colors hover:border-white/50 hover:bg-white/10">
        {playing ? <Pause size={13} weight="fill" /> : <Play size={13} weight="fill" />}
      </button>
      <div ref={box} className="relative h-[40px] min-w-0 flex-1">
        <svg viewBox={`0 0 100 ${HIGH}`} preserveAspectRatio="none" className="absolute inset-x-0 top-0 h-[24px] w-full border-b border-white/25" aria-hidden>
          {bands.map(({ id, colour, points }) => <polygon key={id} points={points} fill={colour} fillOpacity="0.75" />)}
        </svg>
        {width > 0 && marksOf(past, 58 / width).map(({ place: at, says: late }) => (
          <span key={late} style={{ left: `${at * 100}%` }} className="absolute bottom-0 -translate-x-1/2 whitespace-nowrap text-[12px] leading-[14px] text-white/55">{late}</span>
        ))}
        <span aria-hidden style={{ left: `${place * 100}%` }} className="absolute top-[-2px] h-[28px] w-[2px] -translate-x-1/2 bg-white after:absolute after:left-1/2 after:top-1/2 after:h-[14px] after:w-[6px] after:-translate-x-1/2 after:-translate-y-1/2 after:rounded-[2px] after:bg-white" />
        <input
          type="range"
          min={0}
          max={1}
          step={0.002}
          value={place}
          aria-label="Moment"
          aria-valuetext={says}
          onChange={(event) => (setPlaying(false), onPlace(Number(event.target.value)))}
          className="absolute inset-x-[-8px] inset-y-0 h-full w-[calc(100%+16px)] cursor-ew-resize touch-none opacity-0"
        />
      </div>
      <span className="w-[140px] shrink-0 text-right text-[13px] font-semibold leading-[1.2] tabular-nums text-white max-md:w-[92px]">{says}</span>
    </div>
  );
}
