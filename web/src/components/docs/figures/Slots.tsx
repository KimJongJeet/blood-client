import { AHEAD, TURN } from "@/lib/docs/facts";

/** How much of each block in the lane is in, the oldest first. The last places lie ahead of the last end we saw: a block
 *  that is being made, and some that are not yet. */
const LANE = [1, 0.86, 0.6, 0.25, ...Array<number>(AHEAD - 1).fill(0)];
/** Where a leader made no block, counted back from the lane. */
const SKIPPED = 6;

/** Slots in the turns of their leaders: the blocks that passed, and the lane behind them. */
export function Slots() {
  return (
    <figure aria-label={`Slots in groups of four. Behind the blocks that passed comes the lane: ${LANE.length - AHEAD + 1} blocks that are coming in, and ${AHEAD - 1} places for blocks that are not made yet.`} className="card p-4 sm:p-6">
      <Row turns={7} size={[696, 156]} className="max-md:hidden" />
      <Row turns={5} size={[343, 156]} className="md:hidden" />
    </figure>
  );
}

function Row({ turns, size: [w, h], className }: { turns: number; size: [number, number]; className: string }) {
  const slots = turns * TURN;
  const gap = w > 500 ? 10 : 7;
  const step = (w - gap * (turns - 1)) / slots;
  const at = (slot: number) => slot * step + Math.floor(slot / TURN) * gap;
  const middle = (slot: number) => at(slot) + step / 2;
  const front = slots - LANE.length;
  const skipped = front - SKIPPED;
  const [top, tall] = [64, 56];
  return (
    <svg aria-hidden viewBox={`0 0 ${w} ${h}`} className={`block w-full ${className}`}>
      <path d={`M${middle(front)} ${top - 8}V${top - 24}H${middle(slots - 1)}V${top - 8}`} fill="none" stroke="#ffc9a8" strokeWidth={2} />
      <text x={(middle(front) + middle(slots - 1)) / 2} y={top - 36} textAnchor="middle" fill="#ffc9a8" className="text-[17px]">in the lane</text>
      {Array.from({ length: slots }, (_, slot) => {
        const full = slot === skipped ? 0 : slot < front ? 1 : LANE[slot - front];
        const box = { x: at(slot) + 1, width: step - 2, rx: w > 500 ? 6 : 4 };
        if (!full) return <rect key={slot} {...box} y={top} height={tall} fill="none" stroke="rgb(255 255 255 / 0.25)" strokeDasharray="3 4" />;
        return (
          <g key={slot}>
            <rect {...box} y={top} height={tall} fill="#3c3c42" />
            <rect {...box} y={top + tall * (1 - full)} height={tall * full} fill={slot < front ? "#8c1822" : "#d3202b"} />
          </g>
        );
      })}
      <text x={0} y={top + tall + 30} fill="#ff7f79" className="text-[17px] font-semibold">passed</text>
      <text x={middle(skipped)} y={top + tall + 30} textAnchor="middle" fill="rgb(255 255 255 / 0.65)" className="text-[17px]">skipped</text>
      <text x={w} y={top + tall + 30} textAnchor="end" fill="#ffffff" className="text-[17px] font-semibold">not made yet</text>
    </svg>
  );
}
