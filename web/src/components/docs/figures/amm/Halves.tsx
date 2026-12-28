import { type Tone, TONES } from "@/lib/docs/tone";
import { Figure } from "../../Figure";

/** The four products of the halves, and the columns of 32 bits each of them covers, from the left. */
const ROWS: [name: string, from: number, tone: Tone][] = [
  ["a₀ × b₀", 3, "number"],
  ["a₁ × b₀", 2, "key"],
  ["a₀ × b₁", 2, "key"],
  ["a₁ × b₁", 1, "seal"],
];

/** Long multiplication as in school, with digits of 32 bits. */
export function Halves() {
  const cell = "grid h-12 place-items-center rounded-[9px] text-[17px] font-semibold";
  return (
    <Figure
      label="Two numbers of 64 bits are cut into halves. Four products of 64 bits, each in its place, add up to a number of 128 bits."
      caption="30,000,000,000 × 9,900,000,000: the swap of 10 SOL from these pages already needs 69 bits."
    >
      <div className="grid grid-cols-4 gap-x-1 gap-y-1.5 bg-[linear-gradient(90deg,transparent_calc(100%-1px),rgba(255,255,255,0.1)_0)] bg-[length:25%_100%]">
        {[127, 95, 63, 31].map((bit) => <span key={bit} className="pb-1 pl-1 font-mono text-[15px] text-white/60">{bit}</span>)}
        {ROWS.map(([name, from, tone]) => (
          <span key={name} className={cell} style={{ gridColumn: `${from} / span 2`, gridRow: "auto", background: TONES[tone].fill, color: TONES[tone].ink }}>{name}</span>
        )).flatMap((tile, i) => [<span key={`row${i}`} className="col-span-4 h-0" />, tile])}
        <span className="col-span-4 my-1 h-px bg-white/45" />
        <span className={`${cell} col-span-2 border-2 border-blood`}>high</span>
        <span className={`${cell} col-span-2 border-2 border-blood`}>low</span>
      </div>
    </Figure>
  );
}
