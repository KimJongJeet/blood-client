/** One byte bit by bit, as it is in three shreds of the block. */
export function Flags({ rows }: { rows: readonly (readonly [index: number, flags: number, says: string])[] }) {
  return (
    <figure aria-label="The flags byte of three shreds, bit by bit" className="card overflow-hidden p-4 sm:p-6">
      <div className="grid gap-6">
        {rows.map(([index, flags, says]) => (
          <div key={index} className="grid gap-x-7 gap-y-3 md:grid-cols-[130px_minmax(0,352px)_minmax(0,1fr)] md:items-center">
            <p className="text-[18px] font-semibold">Shred {index}</p>
            <div className="grid grid-cols-8 gap-1">
              {Array.from({ length: 8 }, (_, i) => {
                const bit = (flags >> (7 - i)) & 1;
                const ours = i < 2;
                return (
                  <span key={i} className={`grid h-11 place-items-center rounded-[8px] font-mono text-[19px] font-semibold ${ours ? (bit ? "bg-blood text-white" : "border-2 border-blood/70 text-white/80") : "bg-[#29292d] text-white/60"}`}>
                    {bit}
                  </span>
                );
              })}
            </div>
            <p className="text-[17px] leading-snug text-white/75">{says}</p>
          </div>
        ))}
      </div>
      <p className="mt-6 border-t border-white/10 pt-4 text-[16px] leading-relaxed text-white/65">
        The first bit ends the block, the second ends a part of it. The node does not use the other six.
      </p>
    </figure>
  );
}
