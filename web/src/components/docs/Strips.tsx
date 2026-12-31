import { type Tone, TONES } from "@/lib/docs/tone";

export type Piece = readonly [name: string, bytes: number, tone: Tone];
export type Strip = { name: string; pieces: readonly Piece[]; note?: string };

const count = (n: number) => n.toLocaleString("en-US");

/** Lengths side by side on one scale, with one key for all of them. A piece says its size where it has the room. */
export function Strips({ label, strips, unit = "bytes", caption }: { label: string; strips: readonly Strip[]; unit?: string; caption?: React.ReactNode }) {
  const total = (strip: Strip) => strip.pieces.reduce((sum, [, bytes]) => sum + bytes, 0);
  const longest = Math.max(...strips.map(total));
  const key = new Map(strips.flatMap((strip) => strip.pieces.map(([name, , tone]) => [name, tone] as const)));
  return (
    <figure aria-label={label} className="card overflow-hidden">
      <div className="grid gap-7 p-4 sm:p-6">
        {strips.map((strip) => (
          <div key={strip.name}>
            <div className="mb-2.5 flex flex-wrap items-baseline justify-between gap-x-4">
              <span className="text-[18px] font-semibold">{strip.name}</span>
              <span className="text-[16px] text-white/60">{strip.note ?? `${count(total(strip))} ${unit}`}</span>
            </div>
            <div className="flex h-14 gap-0.5" style={{ width: `${(total(strip) / longest) * 100}%` }}>
              {strip.pieces.map(([name, bytes, tone], i) => (
                <span
                  key={i}
                  title={`${name}, ${count(bytes)} ${unit}`}
                  className={`grid min-w-[3px] place-items-center overflow-hidden text-[16px] font-semibold ${i === 0 ? "rounded-l-[9px]" : ""} ${i === strip.pieces.length - 1 ? "rounded-r-[9px]" : ""}`}
                  style={{ flex: `${bytes} 1 0px`, background: TONES[tone].fill, color: TONES[tone].ink }}
                >
                  {bytes / longest > 0.09 && <span className={bytes / longest > 0.2 ? "" : "max-sm:hidden"}>{count(bytes)}</span>}
                </span>
              ))}
            </div>
          </div>
        ))}
        <ul className="flex flex-wrap gap-x-6 gap-y-2.5 border-t border-white/10 pt-5">
          {[...key].map(([name, tone]) => (
            <li key={name} className="flex items-center gap-2.5 text-[16px] text-white/80">
              <span className="size-3.5 rounded-[4px]" style={{ background: TONES[tone].fill }} /> {name}
            </li>
          ))}
        </ul>
      </div>
      {caption && <figcaption className="border-t border-white/10 px-4 py-4 text-[16px] leading-relaxed text-white/65 sm:px-6">{caption}</figcaption>}
    </figure>
  );
}
