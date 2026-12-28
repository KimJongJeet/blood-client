import { DROP } from "@/lib/art";
import { Pixels } from "../Pixels";

type Rung = readonly [title: string, text: string];

/** A tube that is full as far as things are verified and empty above. */
export function Ladder({ label, done, open, between }: { label: string; done: readonly Rung[]; open: readonly Rung[]; between: string }) {
  const rung = ([title, text]: Rung, full: boolean) => (
    <li key={title} className="relative grid gap-x-6 gap-y-0.5 py-3.5 pl-14 md:grid-cols-[186px_minmax(0,1fr)] md:items-baseline">
      {full ? <Pixels art={DROP} className="absolute left-[5px] top-[9px] h-[34px] w-[26px]" /> : <span aria-hidden className="absolute left-[11px] top-[19px] size-3.5 border-2 border-white/30" />}
      <span className={`text-[18px] font-semibold leading-snug ${full ? "" : "text-white/70"}`}>{title}</span>
      <span className="text-[17px] leading-[1.5] text-white/70">{text}</span>
    </li>
  );
  return (
    <figure aria-label={label} className="card p-4 sm:p-6">
      <ul className="relative">
        <span aria-hidden className="absolute inset-y-0 left-0 w-9 rounded-[8px] bg-[#340a14]" />
        {done.map((one) => rung(one, true))}
      </ul>
      <p className="my-4 text-[17px] font-semibold text-[#ffc9a8]">{between}</p>
      <ul className="relative">
        <span aria-hidden className="absolute inset-y-0 left-0 w-9 rounded-[8px] bg-white/[0.05]" />
        {open.map((one) => rung(one, false))}
      </ul>
    </figure>
  );
}
