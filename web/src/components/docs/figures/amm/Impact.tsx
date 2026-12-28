import { FEE } from "@/lib/docs/pool";
import { TONES } from "@/lib/docs/tone";
import { percent } from "@/lib/token";
import { Figure } from "../../Figure";

/** Sizes of a swap, as parts of what the pool has of the token that is paid. */
const SIZES = [0.001, 0.01, 0.05, 0.1, 0.25, 0.5, 1];
const fee = FEE / 10_000;
/** What is lost against the price before the swap. */
const lost = (size: number) => 1 - (1 - fee) / (1 + (1 - fee) * size);

export function Impact() {
  const most = lost(SIZES[SIZES.length - 1]);
  return (
    <Figure
      label="What a swap costs against the price before it, for seven sizes. A thousandth of the pool costs about 1.1%, all of it about 50%."
      caption="Pay in as much as the pool already has, and you get about half of the other side: that is the curve, not the fee. The swap card shows this number before you sign."
    >
      <ul className="grid gap-3.5">
        {SIZES.map((size) => {
          const all = lost(size);
          return (
            <li key={size} className="grid grid-cols-[62px_minmax(0,1fr)_74px] items-center gap-x-4 text-[17px]">
              <span className="text-right font-semibold tabular-nums">{percent(size)}</span>
              <span className="flex h-9 gap-0.5">
                <span className="rounded-l-[6px]" style={{ width: `${(fee / most) * 100}%`, background: TONES.time.fill }} />
                <span className="min-w-[2px] rounded-r-[6px]" style={{ width: `${((all - fee) / most) * 100}%`, background: TONES.seal.fill }} />
              </span>
              <span className="tabular-nums text-white/85">{all.toLocaleString("en-US", { style: "percent", minimumFractionDigits: 1, maximumFractionDigits: 1 })}</span>
            </li>
          );
        })}
      </ul>
      <ul className="mt-6 flex flex-wrap gap-x-6 gap-y-2.5 border-t border-white/10 pt-5 text-[16px] text-white/80">
        <li className="flex items-center gap-2.5"><span className="size-3.5 rounded-[4px]" style={{ background: TONES.time.fill }} /> Fee of {percent(fee)}</li>
        <li className="flex items-center gap-2.5"><span className="size-3.5 rounded-[4px]" style={{ background: TONES.seal.fill }} /> The curve</li>
        <li className="text-white/60">On the left: the size of the swap, as a part of the pool</li>
      </ul>
    </Figure>
  );
}
