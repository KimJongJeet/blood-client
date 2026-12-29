export type Row = readonly React.ReactNode[];

interface Props {
  label: string;
  head: readonly string[];
  rows: readonly Row[];
  /** Grid columns, on wide screens. */
  widths: string;
  /** Columns that need their heading beside the value once a row is folded up. */
  named?: readonly number[];
  /** Compact density for long API reference tables. */
  dense?: boolean;
}

/** A table. On a phone every row becomes a small list, its first cell on top. */
export function Table({ label, head, rows, widths, named = [], dense = false }: Props) {
  return (
    <div role="table" aria-label={label} className="card overflow-hidden" style={{ "--widths": widths } as React.CSSProperties}>
      <div role="row" className={`grid gap-x-5 border-b border-white/10 bg-white/[0.03] px-5 ${dense ? "py-2.5 text-[14px]" : "py-3.5 text-[15px]"} text-white/60 max-md:sr-only md:grid-cols-(--widths)`}>
        {head.map((name) => <span key={name} role="columnheader">{name}</span>)}
      </div>
      {rows.map((row, i) => (
        <div key={i} role="row" className={`grid gap-x-5 gap-y-1.5 border-b border-white/[0.07] px-4 ${dense ? "py-3 text-[15.5px] leading-[1.45]" : "py-4 text-[17px] leading-[1.5]"} last:border-0 sm:px-5 md:grid-cols-(--widths) md:items-baseline`}>
          {row.map((cell, k) => (
            <div key={k} role="cell" className={k === 0 ? "min-w-0 break-words font-semibold text-white" : "min-w-0 break-words text-white/75"}>
              {named.includes(k) && <span aria-hidden className="mr-2 text-white/55 md:hidden">{head[k]}</span>}
              {cell}
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}
