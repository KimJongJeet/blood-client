import { amount, dollars, percent } from "@/lib/money";
import { type Drawing, ends } from "./draw";

/** The candle under the pointer in numbers, or the last one. */
export function Legend({ drawing }: { drawing: Drawing }) {
  const { look } = drawing.view.use();
  if (!look) return null;
  const { cut, candle, bought, sold } = look;
  const { open, close, volume } = candle;
  const tone = close >= open ? "text-up" : "text-down";
  return (
    <div className="pointer-events-none absolute left-3 top-2 z-10 flex flex-wrap gap-x-3 pr-[88px] text-[13px] leading-5 tabular-nums text-white/55">
      {ends(candle, cut).map((value, i) => <span key={i}>{"OHLC"[i]} <span className={`font-medium ${tone}`}>{value}</span></span>)}
      <span>Vol <span className="font-medium text-white/85">{cut.unit === "usd" ? dollars(volume) : `${amount(volume)} SOL`}</span></span>
      <span className={`font-medium ${tone}`}>{percent((close / open - 1) * 100)}</span>
      {bought > 0 && <span className="font-medium text-up">Creator bought {dollars(bought)}</span>}
      {sold > 0 && <span className="font-medium text-down">Creator sold {dollars(sold)}</span>}
    </div>
  );
}
