import { CornersIn, CornersOut } from "@phosphor-icons/react";
import { type Step, STEPS } from "@/lib/candles";
import { choose, type useChoice } from "./choice";

const CHIP = "h-[34px] rounded-[8px] px-2.5 text-[14px] font-semibold tabular-nums transition-colors focus-visible:outline-offset-0";
const ON = "bg-white/[0.13] text-white";
const OFF = "text-white/60 hover:bg-white/[0.07] hover:text-white";

const SPOKEN: Record<Step, string> = { "1s": "1 second", "15s": "15 seconds", "1m": "1 minute", "5m": "5 minutes", "15m": "15 minutes", "1h": "1 hour", "4h": "4 hours", "1d": "1 day" };

/** What can be chosen: how long a candle is, what it stands for, and how the chart is drawn. */
export function Bar({ choice, full, onFull }: { choice: ReturnType<typeof useChoice>; full: boolean; onFull: () => void }) {
  const { step, what, unit, log, cut } = choice;
  return (
    <div className="flex shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 border-b border-white/10 px-1.5 py-[5px] @min-[720px]:px-2">
      <div role="group" aria-label="Length of a candle" className="flex gap-0.5 @max-[720px]:w-full">
        {STEPS.map((one) => (
          <button key={one} type="button" onClick={() => cut(one)} aria-pressed={one === step} aria-label={SPOKEN[one]} className={`${CHIP} @max-[720px]:flex-1 @max-[720px]:px-0 ${one === step ? "bg-blood text-white" : OFF}`}>
            {one}
          </button>
        ))}
      </div>
      <div className="flex items-center gap-1.5 @max-[720px]:w-full @max-[720px]:justify-between @min-[720px]:gap-2.5">
        <Switch name="Shown as" at={what} of={[["cap", "Market cap"], ["price", "Price"]]} pick={(what) => choose({ what })} />
        <Switch name="Currency" at={unit} of={[["usd", "USD"], ["sol", "SOL"]]} pick={(unit) => choose({ unit })} />
        <div className="flex gap-0.5">
          <button type="button" onClick={() => choose({ log: !log })} aria-pressed={log} aria-label="Logarithmic scale" title="Logarithmic scale" className={`${CHIP} ${log ? ON : OFF}`}>Log</button>
          <button type="button" onClick={onFull} aria-pressed={full} aria-label={full ? "Leave full screen" : "Full screen"} title={full ? "Leave full screen" : "Full screen"} className={`${CHIP} grid w-[36px] place-items-center px-0 ${OFF}`}>
            {full ? <CornersIn size={19} weight="bold" /> : <CornersOut size={19} weight="bold" />}
          </button>
        </div>
      </div>
    </div>
  );
}

function Switch<T extends string>({ name, at, of, pick }: { name: string; at: T; of: [T, string][]; pick: (one: T) => void }) {
  return (
    <div role="group" aria-label={name} className="flex rounded-[9px] border border-white/10">
      {of.map(([one, text]) => (
        <button key={one} type="button" onClick={() => pick(one)} aria-pressed={one === at} className={`${CHIP} -my-px first:-ml-px last:-mr-px ${one === at ? ON : OFF}`}>
          {text}
        </button>
      ))}
    </div>
  );
}
