import { CHECKS } from "@/lib/docs/facts";

const COLOURS = { sets: "#d3202b", transactions: "#8f8f95" };

/** Dots of one kind in columns of as many as the node verifies in a slice of work. */
const columns = (kind: keyof typeof COLOURS, count: number) =>
  Array.from({ length: Math.ceil(count / CHECKS) }, (_, i) => ({ kind, dots: Math.min(CHECKS, count - i * CHECKS) }));

/** All signatures of a block: the leader's on every set, then those on the transactions. */
export function Checks({ sets, signatures }: { sets: number; signatures: number }) {
  const all = [...columns("sets", sets), ...columns("transactions", signatures)];
  return (
    <figure aria-label={`${sets + signatures} signatures in columns of ${CHECKS}`} className="card overflow-hidden p-4 sm:p-6">
      <div className="grid gap-[2px] sm:gap-1" style={{ gridTemplateColumns: `repeat(${all.length}, minmax(0, 1fr))` }}>
        {all.map(({ kind, dots }, column) => (
          <span key={column} className="grid content-start justify-items-center gap-[3px] rounded-[6px] bg-white/[0.05] py-1.5 sm:gap-1">
            {Array.from({ length: dots }, (_, i) => <span key={i} className="size-[6px] rounded-full sm:size-[11px]" style={{ background: COLOURS[kind] }} />)}
          </span>
        ))}
      </div>
      <div className="mt-3 flex justify-between text-[16px] text-white/60">
        <span>{sets + signatures} signatures</span>
        <span>a column is about 1 ms</span>
      </div>
      <ul className="mt-5 flex flex-wrap gap-x-6 gap-y-2 border-t border-white/10 pt-5 text-[16px] text-white/80">
        {([["sets", `${sets} on sets, as they come in`], ["transactions", `${signatures} on transactions, once the block is whole`]] as const).map(([kind, name]) => (
          <li key={kind} className="flex items-center gap-2.5">
            <span className="size-3.5 shrink-0 rounded-full" style={{ background: COLOURS[kind] }} /> {name}
          </li>
        ))}
      </ul>
    </figure>
  );
}
