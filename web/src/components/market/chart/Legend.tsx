import { amount, dollars, percent } from "@/lib/money";
import { type Drawing, ends, type RoleFlow } from "./draw";

/** The candle under the pointer in numbers, or the last one, plus hovered role volumes. */
export function Legend({ drawing }: { drawing: Drawing }) {
  const { look } = drawing.view.use();
  if (!look) return null;
  const { cut, candle, flow } = look;
  const { open, close, volume } = candle;
  const tone = close >= open ? "text-up" : "text-down";
  return (
    <div className="pointer-events-none absolute left-2.5 top-1.5 z-10 flex flex-wrap gap-x-2.5 pr-[78px] text-[12px] leading-4 tabular-nums text-white/55">
      {ends(candle, cut).map((value, i) => (
        <span key={i}>
          {"OHLC"[i]} <span className={`font-medium ${tone}`}>{value}</span>
        </span>
      ))}
      <span>
        Vol <span className="font-medium text-white/85">{cut.unit === "usd" ? dollars(volume) : `${amount(volume)} SOL`}</span>
      </span>
      <span className={`font-medium ${tone}`}>{percent((close / open - 1) * 100)}</span>
      <FlowReadout label="Dev" flow={flow.dev} buyTone="text-up" sellTone="text-down" />
      <FlowReadout label="You" flow={flow.mine} buyTone="text-bone" sellTone="text-accent" />
      <FlowReadout label="Bundlers" flow={flow.bundler} buyTone="text-[#f59e0b]" sellTone="text-down" />
    </div>
  );
}

function FlowReadout({
  label,
  flow,
  buyTone,
  sellTone,
}: {
  label: string;
  flow: RoleFlow;
  buyTone: string;
  sellTone: string;
}) {
  if (flow.bought <= 0 && flow.sold <= 0) return null;
  return (
    <span>
      {label}{" "}
      {flow.bought > 0 && <span className={`font-medium ${buyTone}`}>bought {dollars(flow.bought)}</span>}
      {flow.bought > 0 && flow.sold > 0 && <span className="mx-1 text-white/30">·</span>}
      {flow.sold > 0 && <span className={`font-medium ${sellTone}`}>sold {dollars(flow.sold)}</span>}
    </span>
  );
}
