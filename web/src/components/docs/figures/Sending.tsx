"use client";

import { useFeed } from "@/lib/feed";
import { count, size } from "@/lib/format";

type Bar = readonly [name: string, bytes: number, how: string, colour: string];

/** What the node may put on the wire in a second, to scale, and what it has sent so far. */
export function Sending({ bars }: { bars: readonly Bar[] }) {
  const { live } = useFeed();
  const most = Math.max(...bars.map(([, bytes]) => bytes));
  return (
    <figure aria-label="Bytes the node may send in a second" className="card overflow-hidden">
      <div className="grid gap-6 p-4 sm:p-6">
        {bars.map(([name, bytes, how, colour]) => (
          <div key={name}>
            <div className="mb-2.5 flex flex-wrap items-baseline justify-between gap-x-4">
              <span className="text-[18px] font-semibold">{name}</span>
              <span className="text-[17px] text-white/70">{how}, {size(bytes)} a second</span>
            </div>
            <div className="h-7 rounded-[8px]" style={{ width: `${(bytes / most) * 100}%`, background: colour }} />
          </div>
        ))}
      </div>
      <figcaption className="border-t border-white/10 px-4 py-4 text-[16px] leading-relaxed text-white/65 sm:px-6">
        {live && live.up > 60
          ? `Live: ${count(Math.round(live.asked / live.up))} questions for shreds and ${count(Math.round(live.sent / live.up))} gossip packets sent a second, on average since the node started.`
          : "Payload only, without the 28 bytes of UDP and IP in front of every packet."}
      </figcaption>
    </figure>
  );
}
