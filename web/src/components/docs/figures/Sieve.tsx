"use client";

import { useFeed } from "@/lib/feed";
import { count } from "@/lib/format";
import { Figure } from "../Figure";

/** The gates a gossip record goes through, in the order the node takes them. */
const GATES: [name: string, text: string][] = [
  ["Can it be read to its end?", "A record does not say how long it is. If one is cut or padded, the rest of the packet is dropped."],
  ["Is it of our network?", "A contact with another shred version stops here."],
  ["Is its clock near ours?", "A contact more than ten minutes off is old news or a lie."],
  ["Is it newer than ours?", "Our filter tells the others what to leave out. What comes twice all the same stops here, before it costs anything."],
  ["Did its node sign it?", "Ed25519 over the exact bytes. It costs the most, so it comes last."],
];

/** The stream of records: at the top all that were read, at the foot those let in, on one scale. */
export function Sieve() {
  const { live } = useFeed();
  const share = live?.records ? live.verified / live.records : 1;
  const wide = (gate: number) => 100 - (100 - 100 * share) * (gate / GATES.length);
  return (
    <Figure
      label="Five gates a record passes before it changes anything"
      caption="The foot is as wide as the share that was let in. How many stopped at which gate the node does not count."
    >
      <Total value={live?.records} name="records read since the node started" />
      <ol className="my-4">
        {GATES.map(([name, text], i) => (
          <li key={name} className="grid grid-cols-[72px_minmax(0,1fr)] items-stretch gap-x-5 sm:grid-cols-[150px_minmax(0,1fr)] sm:gap-x-7">
            <svg aria-hidden viewBox="0 0 100 100" preserveAspectRatio="none" className="h-full min-h-[84px] w-full overflow-visible">
              <path d={stream(wide(i), wide(i + 1), i < GATES.length - 1)} fill="#a81722" />
              <path d="M0 50H100" stroke="#0b0b0c" strokeWidth={3} strokeDasharray="7 4" vectorEffect="non-scaling-stroke" />
            </svg>
            <div className="self-center py-3.5">
              <p className="text-[18px] font-semibold leading-snug">{name}</p>
              <p className="mt-1 text-[17px] leading-[1.5] text-white/70">{text}</p>
            </div>
          </li>
        ))}
      </ol>
      <div className="grid gap-4 sm:grid-cols-2">
        <Total value={live?.verified} name="were new and let in" />
        <Total value={live?.rejected} name="bad signatures" />
      </div>
    </Figure>
  );
}

/** One gate's piece of the stream, `from` wide at the top and `to` at the foot. It reaches under the next one, so that no seam shows. */
function stream(from: number, to: number, more: boolean): string {
  const [a, b, c, d] = [50 - from / 2, 50 + from / 2, 50 + to / 2, 50 - to / 2].map((x) => +x.toFixed(2));
  return `M${a} 0H${b}C${b} 60 ${c} 40 ${c} 100${more ? "v2" : ""}H${d}V100C${d} 40 ${a} 60 ${a} 0`;
}

function Total({ value, name }: { value: number | undefined; name: string }) {
  return (
    <p className="flex flex-wrap items-baseline gap-x-3">
      <span className="figures min-w-[2ch] text-[32px]">{value === undefined ? "…" : count(value)}</span>
      <span className="text-[17px] text-white/70">{name}</span>
    </p>
  );
}
