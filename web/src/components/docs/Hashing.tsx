import { type Tone, TONES } from "@/lib/docs/tone";

export type Input = readonly [name: string, tone: Tone, size: string];

/** What goes into a hash, piece by piece, and what comes out. */
export function Hashing({ label, hashes, how = "SHA-256", caption }: { label: string; hashes: readonly { name: string; into: readonly Input[]; out: string }[]; how?: string; caption?: React.ReactNode }) {
  return (
    <figure aria-label={label} className="card overflow-hidden">
      <div className="grid gap-8 p-4 sm:p-6">
        {hashes.map(({ name, into, out }) => (
          <div key={name}>
            <p className="text-[18px] font-semibold">{name}</p>
            <div className="mt-3 flex items-stretch gap-0.5 max-md:flex-col">
              {into.map(([piece, tone, size], i) => (
                <div
                  key={piece}
                  className={`grid min-w-0 content-center gap-0.5 px-4 py-3 max-md:first:rounded-t-[11px] md:first:rounded-l-[11px] ${i === into.length - 1 ? "md:flex-1" : ""}`}
                  style={{ background: TONES[tone].fill, color: TONES[tone].ink }}
                >
                  <span className="text-[17px] font-semibold leading-snug [overflow-wrap:anywhere]">{piece}</span>
                  <span className="text-[15px] opacity-80">{size}</span>
                </div>
              ))}
              <div className="grid shrink-0 content-center gap-0.5 border-2 border-blood bg-ink px-4 py-3 max-md:rounded-b-[11px] md:rounded-r-[11px]">
                <span className="text-[17px] font-semibold leading-snug">{how}</span>
                <span className="text-[15px] text-white/75">{out}</span>
              </div>
            </div>
          </div>
        ))}
      </div>
      {caption && <figcaption className="border-t border-white/10 px-4 py-4 text-[16px] leading-relaxed text-white/65 sm:px-6">{caption}</figcaption>}
    </figure>
  );
}
