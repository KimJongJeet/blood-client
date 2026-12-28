export type Message = {
  from: "left" | "right";
  name: string;
  /** What it carries. */
  says: string;
  bytes?: string;
};

/** Messages between two sides, from the first at the top to the last. */
export function Exchange({ label, left, right, messages, caption }: { label: string; left: string; right: string; messages: readonly Message[]; caption?: React.ReactNode }) {
  return (
    <figure aria-label={label} className="card overflow-hidden">
      <div className="px-4 pb-6 pt-5 sm:px-6">
        <div className="flex justify-between gap-4">
          {[left, right].map((side, i) => (
            <span key={side} className={`flex h-11 items-center rounded-[11px] px-4 font-display text-[20px] leading-[1.13] ${i ? "border border-white/20 bg-white/[0.05]" : "bg-blood"}`}>
              <span className="mt-1">{side}</span>
            </span>
          ))}
        </div>
        <ol className="relative mt-1 grid gap-6 px-5 pb-1 pt-6">
          <span aria-hidden className="absolute inset-y-0 left-5 w-0.5 bg-blood/70" />
          <span aria-hidden className="absolute inset-y-0 right-5 w-0.5 bg-white/25" />
          {messages.map((message, i) => {
            const back = message.from === "right";
            return (
              <li key={i} className="grid gap-2">
                <div className="flex flex-wrap items-baseline justify-between gap-x-4 px-5">
                  <span className="text-[18px] font-semibold">{message.name}</span>
                  {message.bytes && <span className="text-[16px] text-white/60">{message.bytes}</span>}
                </div>
                <svg aria-hidden viewBox="0 0 640 14" preserveAspectRatio="none" className="h-3.5 w-full overflow-visible">
                  <path d={back ? "M640 7H4" : "M0 7H636"} stroke={back ? "rgb(255 255 255 / 0.4)" : "#d3202b"} strokeWidth={2.5} vectorEffect="non-scaling-stroke" />
                  <path d={back ? "M12 1L2 7L12 13" : "M628 1L638 7L628 13"} fill="none" stroke={back ? "rgb(255 255 255 / 0.6)" : "#d3202b"} strokeWidth={2.5} strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
                </svg>
                <p className="px-5 text-[17px] leading-[1.5] text-white/70">{message.says}</p>
              </li>
            );
          })}
        </ol>
      </div>
      {caption && <figcaption className="border-t border-white/10 px-4 py-4 text-[16px] leading-relaxed text-white/65 sm:px-6">{caption}</figcaption>}
    </figure>
  );
}
