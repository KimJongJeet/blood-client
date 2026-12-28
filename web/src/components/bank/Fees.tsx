"use client";

import NumberFlow from "@number-flow/react";
import { motion, useReducedMotion } from "motion/react";
import { type RefObject, useMemo, useState } from "react";
import type { Bank } from "@/lib/bank-types";
import { amount, coins, dayName, digits, dollars, ticker, unit } from "./figures";

/** Tubes the rack has room for at least, and how many days it shows at most. */
const ROOM = 8;
const MOST = 30;

const VIEWS = [["daily", "Daily"], ["whole", "Cumulative"]] as const;
type View = (typeof VIEWS)[number][0];

/** What the coin earned: one tube for every day, all of them draining into `vein`. */
export function Fees({ bank, vein, className = "" }: { bank: Bank | null; vein: RefObject<HTMLDivElement | null>; className?: string }) {
  const [view, setView] = useState<View>("daily");
  return (
    <section className={`card flex flex-col p-5 sm:p-8 lg:pb-7 ${className}`}>
      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
        <h2 className="font-display text-[25px] leading-[1.13]">Creator fees</h2>
        {bank?.coin && (
          <div className="flex gap-0.5 rounded-[12px] bg-white/[0.07] p-1">
            {VIEWS.map(([id, name]) => (
              <button key={id} type="button" onClick={() => setView(id)} aria-pressed={view === id} className={`h-9 rounded-[9px] px-3.5 text-[16px] font-medium transition-colors ${view === id ? "bg-blood text-white" : "text-white/70 hover:text-white"}`}>
                {name}
              </button>
            ))}
          </div>
        )}
      </div>
      <p className="figures mt-4 whitespace-nowrap text-[clamp(3.1rem,6.2vw,5.4rem)]">
        {bank ? <NumberFlow value={bank.earned} format={{ maximumFractionDigits: digits(bank.earned) }} suffix={unit(bank)} locales="en-US" /> : "…"}
      </p>
      <p className="mt-2 min-h-7 text-[18px] text-white/70">{bank && (bank.coin ? `About ${dollars(bank.earned * bank.usd)}, all since the launch` : "Every trade on pump.fun leaves one behind.")}</p>

      <Rack bank={bank} view={view} />
      {/* The vein is drawn in here, out to the edge of the card. */}
      <div ref={vein} className="-mr-5 h-[18px] sm:-mr-8" />
      <Foot bank={bank} />
    </section>
  );
}

type Tube = { day: number; earned: number; spent: number; bought: number };

function Rack({ bank, view }: { bank: Bank | null; view: View }) {
  const [chosen, setChosen] = useState<number | null>(null);
  const calm = useReducedMotion();
  const tubes = useMemo(() => {
    const sum = { earned: 0, spent: 0, bought: 0 };
    const days = (bank?.days ?? []).map(([day, earned, spent, bought]): Tube => {
      if (view === "daily") return { day, earned, spent, bought };
      return { day, earned: (sum.earned += earned), spent: (sum.spent += spent), bought: (sum.bought += bought) };
    });
    return days.slice(-MOST);
  }, [bank?.days, view]);
  const slots = Math.max(tubes.length, ROOM);
  const top = Math.max(...tubes.map((tube) => tube.earned), 0) || 1;
  const open = chosen === null ? undefined : tubes[chosen];
  /** With many days only some of them can carry their figures. */
  const roomy = slots <= 10;

  return (
    <div className="relative mt-auto pt-7" onPointerLeave={() => setChosen(null)}>
      <ul className="flex h-[188px]" aria-label="Creator fees, day by day">
        {Array.from({ length: slots }, (_, i) => {
          const tube = tubes[i];
          return (
            <li key={i} aria-hidden={!tube} aria-label={tube && `${dayName(tube.day)}: ${amount(tube.earned)}${unit(bank)}`} className="flex min-w-0 flex-1 flex-col items-center" onPointerEnter={() => setChosen(tube ? i : null)} onClick={() => setChosen(tube ? i : null)}>
              <span className={`figures h-6 text-[16px] tabular-nums transition-colors sm:text-[18px] ${i === chosen ? "text-white" : "text-white/75"}`}>{tube && roomy ? short(tube.earned) : ""}</span>
              <span className={`vial relative w-[62%] max-w-12 flex-1 transition-colors ${roomy ? "" : "[--step:2px]"} ${i === chosen ? "bg-[#ffdac8]" : "bg-[#6d5450]"}`}>
                <span className="vial absolute inset-x-[var(--step,4px)] bottom-[var(--step,4px)] top-0 block overflow-hidden bg-[#12050a]">
                <motion.span
                  className="absolute inset-x-0 bottom-0 block"
                  initial={{ height: "0%" }}
                  animate={{ height: tube?.earned ? `max(${(tube.earned / top) * 94}%, 6px)` : "0%" }}
                  transition={calm ? { duration: 0 } : { duration: 0.9, delay: i * 0.03, ease: [0.22, 1, 0.36, 1] }}
                  style={{ background: "linear-gradient(90deg, transparent 12%, rgba(255,132,112,.55) 12% 24%, transparent 24% 86%, rgba(0,0,0,.28) 86%), #df2f34" }}
                >
                  {tube && <span className="absolute inset-x-0 top-0 block h-1 bg-[#ff8470]" />}
                </motion.span>
                </span>
              </span>
              {/* The neck that drains into the vein. */}
              <span className={`h-3 w-2 max-w-[40%] ${tube?.earned ? "bg-[#951627]" : "bg-[#6d5450]"}`} />
            </li>
          );
        })}
      </ul>
      {open && chosen !== null && (
        <div
          className="pointer-events-none absolute bottom-[calc(100%-22px)] z-20 whitespace-nowrap rounded-[13px] border border-white/20 bg-ink px-4 py-3 text-[16px] tabular-nums shadow-[0_18px_44px_rgba(0,0,0,0.8)]"
          style={{ left: `${((chosen + 0.5) / slots) * 100}%`, transform: `translateX(-${Math.round((chosen / (slots - 1)) * 100)}%)` }}
        >
          <p className="text-[17px] font-semibold">{view === "daily" ? "" : "Up to "}{dayName(open.day, true)}</p>
          <Line name="Fees">{amount(open.earned)}{unit(bank)}</Line>
          <Line name="Spent on buys">{amount(open.spent)}{unit(bank)}</Line>
          <Line name="Bought">{coins(open.bought)} {ticker(bank)}</Line>
        </div>
      )}
      <Dates tubes={tubes} slots={slots} />
    </div>
  );
}

/** Three figures are enough on a tube. */
const short = (n: number) => n.toLocaleString("en-US", { maximumFractionDigits: n >= 100 ? 0 : n >= 10 ? 1 : 2, minimumFractionDigits: n >= 100 ? 0 : 1 });

function Line({ name, children }: { name: string; children: React.ReactNode }) {
  return <p className="mt-0.5 flex justify-between gap-6 text-white/65">{name} <span className="text-white">{children}</span></p>;
}

/** The days, under the vein. */
function Dates({ tubes, slots }: { tubes: Tube[]; slots: number }) {
  const every = Math.ceil(slots / 8);
  return (
    <ol className="absolute inset-x-0 top-full mt-[28px] flex text-[15px] text-white/60" aria-hidden>
      {Array.from({ length: slots }, (_, i) => (
        <li key={i} className="flex min-w-0 flex-1 justify-center overflow-visible whitespace-nowrap">
          {tubes[i] && i % every === 0 && (
            <>
              <span className="sm:hidden">{dayName(tubes[i].day).split(" ")[1]}</span>
              <span className="max-sm:hidden">{dayName(tubes[i].day)}</span>
            </>
          )}
        </li>
      ))}
    </ol>
  );
}

/** Where the fees went. Its height sets the vein on a line with the heart in the next card. */
function Foot({ bank }: { bank: Bank | null }) {
  return (
    <dl className="mt-[52px] grid grid-cols-2 gap-x-6 border-t border-white/10 pt-5 lg:h-[106px]">
      {([["Went into buys", bank?.spent], ["Went to the node", bank?.node]] as const).map(([name, value]) => (
        <div key={name}>
          <dt className="text-[17px] text-white/70">{name}</dt>
          <dd className="figures mt-2 whitespace-nowrap text-[clamp(1.6rem,2.4vw,2rem)]">
            {value === undefined ? "…" : <NumberFlow value={value} format={{ maximumFractionDigits: digits(value) }} suffix={unit(bank)} locales="en-US" />}
          </dd>
        </div>
      ))}
    </dl>
  );
}
