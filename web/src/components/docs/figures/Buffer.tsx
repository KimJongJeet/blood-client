/** Packets lost before and after the socket's waiting room was widened. */
export function Buffer({ rows }: { rows: readonly (readonly [name: string, room: string, lost: number])[] }) {
  return (
    <figure aria-label="Packets lost with a small and with a large receive buffer" className="card overflow-hidden p-4 sm:p-6">
      <div className="grid gap-7">
        {rows.map(([name, room, lost]) => (
          <div key={name}>
            <div className="mb-2.5 flex flex-wrap items-baseline justify-between gap-x-4">
              <span className="text-[18px] font-semibold">{name}, {room}</span>
              <span className="figures text-[26px]">{lost}% lost</span>
            </div>
            <div className="flex h-9 overflow-hidden rounded-[9px] bg-[#55555c]">
              <div className="h-full bg-blood" style={{ width: `${lost}%` }} />
            </div>
          </div>
        ))}
        <ul className="flex flex-wrap gap-x-6 gap-y-2 border-t border-white/10 pt-5 text-[16px] text-white/80">
          <li className="flex items-center gap-2.5"><span className="size-3.5 rounded-[4px] bg-blood" /> dropped by the kernel</li>
          <li className="flex items-center gap-2.5"><span className="size-3.5 rounded-[4px] bg-[#55555c]" /> read by the node</li>
        </ul>
      </div>
    </figure>
  );
}
