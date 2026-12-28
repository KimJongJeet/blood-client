"use client";

import NumberFlow from "@number-flow/react";
import { useRef } from "react";
import { useFeed } from "@/lib/feed";
import { span } from "@/lib/format";
import { usePixels } from "@/lib/use-pixels";

/** Seconds across the screen of the monitor. */
const WINDOW = 9;
/** The inks of the trace, from the pen back to what is about to be wiped. */
const FADE = [10, 9, 8, 8, 8, 7, 7, 6, 6, 5, 4, 3];

const bump = (u: number, at: number, width: number) => Math.exp(-(((u - at) / width) ** 2));

/** One heartbeat over 0..1, the way a monitor draws it; the tall spike is 1 high. */
const heartbeat = (u: number) =>
  0.11 * bump(u, 0.17, 0.035) - 0.13 * bump(u, 0.335, 0.014) + bump(u, 0.37, 0.017) - 0.27 * bump(u, 0.41, 0.016) + 0.2 * bump(u, 0.62, 0.055);

export function Pulse() {
  const { live } = useFeed();
  const beats = useRef<number[]>([]);
  const seen = useRef({ at: 0, clock: 0 });
  /** Packets of the tallest beat on the screen; it follows slowly, or the trace would jump. */
  const top = useRef(0);

  if (live && live.at !== seen.current.at) {
    if (beats.current.length === 0) beats.current = live.rate.slice(-WINDOW - 1);
    else beats.current.push(live.rate.at(-1) ?? 0);
    seen.current = { at: live.at, clock: typeof performance === "undefined" ? 0 : performance.now() / 1000 };
  }

  const canvas = usePixels((width) => (width < 640 ? 3 : 4), 30, (field, seconds) => {
    const { width, height } = field;
    for (let x = 0; x < width; x += 12) for (let y = 0; y < height; y += 2) field.dot(x, y, 2);
    for (let y = height - 12; y > 0; y -= 12) for (let x = 0; x < width; x += 2) field.dot(x, y, 2);
    const list = beats.current;
    if (!list.length) return;
    const now = list.length - 1 + Math.min(seconds - seen.current.clock, 0.999);
    const most = Math.max(...list.slice(-WINDOW - 1), 1);
    top.current += (most - top.current) * (top.current ? 0.06 : 1);
    const [floor, tall] = [Math.round(height * 0.8), height * 0.42];
    const yAt = (t: number) => Math.round(floor - heartbeat(t - Math.floor(t)) * tall * Math.min((list[Math.floor(t)] ?? 0) / top.current, 1.15));

    // The trace is swept from left to right; just ahead of the pen the previous sweep is wiped.
    const pen = (now % WINDOW) / WINDOW;
    let last: number | null = null;
    for (let x = 0; x < width; x++) {
      const age = (((pen - x / width) % 1) + 1) % 1;
      const t = now - age * WINDOW;
      if (t < 0 || age > 0.94) {
        last = null;
        continue;
      }
      const y = yAt(t);
      const ink = FADE[Math.floor(age * FADE.length)];
      const [from, to] = last === null || age < 1 / width ? [y, y] : [Math.min(last, y), Math.max(last, y)];
      field.rect(x, from, 1, to - from + 2, ink);
      last = y;
    }
    const [x, y] = [Math.floor(pen * width), yAt(now)];
    field.rect(x - 1, y - 1, 4, 4, 10);
    field.rect(x, y, 2, 2, 13);
  });

  const vitals: [label: string, value: number, unit?: string][] = [
    ["nodes known", live?.nodes ?? 0],
    ["of them answering", live?.answering ?? 0],
    ["signatures checked", live?.verified ?? 0],
    ["forged ones thrown out", live?.rejected ?? 0],
    ["median round trip", live?.rtt ?? 0, " ms"],
    ["newest verified slot", live?.blocks.at(-1)?.[0] ?? 0],
  ];

  return (
    <section className="card grid gap-px overflow-hidden bg-white/10 lg:grid-cols-[1.4fr_1fr]">
      <div className="relative min-h-[440px] overflow-hidden bg-panel">
        <canvas ref={canvas} className="absolute left-0 top-0 [image-rendering:pixelated]" aria-hidden />
        <div className="pointer-events-none relative p-5 sm:p-9">
          <p className="figures text-[clamp(3.4rem,6.4vw,5.6rem)]">
            {live ? <NumberFlow value={live.rate.at(-1) ?? 0} locales="en-US" /> : "…"}
          </p>
          <p className="mt-2 text-[18px] text-white/75">packets in the last second</p>
        </div>
      </div>
      <dl className="grid grid-cols-2 gap-px bg-white/10 max-lg:border-t max-lg:border-white/10">
        {vitals.map(([label, value, unit]) => (
          <div key={label} className="flex min-h-[132px] flex-col justify-between bg-panel p-4 sm:p-5 lg:p-7">
            <dt className="text-[17px] leading-tight text-white/70">{label}</dt>
            <dd className="figures mt-4 whitespace-nowrap text-[18px] sm:text-[28px] lg:text-[clamp(1.25rem,1.95vw,1.8rem)]">
              {live ? <NumberFlow value={value} suffix={unit} locales="en-US" /> : "…"}
            </dd>
          </div>
        ))}
      </dl>
      <p className="bg-panel px-5 py-5 text-[17px] text-white/70 sm:px-9 lg:col-span-2">
        Running for {live ? span(live.up) : "…"} as <span className="break-all text-white">{live?.me ?? "…"}</span>
      </p>
    </section>
  );
}
