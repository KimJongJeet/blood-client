import type { Pools } from "@/lib/more-read";
import { VenueMark } from "../icons/BrandIcons";

const names = (all: string[]) => (all.length > 1 ? `${all.slice(0, -1).join(", ")} and ${all.at(-1)}` : all[0]);

/** Stands in the chart's place for a coin of which only the pools are known: where it is traded, and the way there. */
export function NoChart({ symbol, pools, onPools }: { symbol: string; pools: Pools | null; onPools: () => void }) {
  const dexes = [...new Set(pools?.pools.map(({ dex }) => dex))].slice(0, 3);
  return (
    <div className="absolute inset-0 z-10 grid place-items-center pb-8">
      <div className="flex flex-col items-center px-6 text-center">
        <p className="flex items-center gap-3">{dexes.map((dex) => <VenueMark key={dex} venue={dex} size={26} label={dex} />)}</p>
        <p className="mt-4 text-[17px] font-semibold text-bone">No chart for {symbol || "this coin"}</p>
        {dexes.length > 0 && <p className="mt-1 text-[14px] text-white/60">It trades on {names(dexes)}.</p>}
        <button type="button" onClick={onPools} className="mt-4 h-9 rounded-[8px] border border-white/15 bg-white/[0.03] px-4 text-[14px] font-semibold text-white/85 transition-colors hover:border-white/30 hover:bg-white/[0.07] hover:text-white">
          See its pools
        </button>
      </div>
    </div>
  );
}
