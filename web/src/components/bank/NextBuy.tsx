"use client";

import NumberFlow from "@number-flow/react";
import { Heart } from "@phosphor-icons/react";
import { motion, useReducedMotion } from "motion/react";
import type { Bank } from "@/lib/bank-types";
import { amount, digits, ticker, unit } from "./figures";

/** Where on the barrel the mark is. */
const MARK = 0.82;
/** Graduations up to the mark. */
const LINES = 5;

/** What has come together for the next buy, and the rules the heart keeps. */
export function NextBuy({ bank }: { bank: Bank | null }) {
  const { has, needs } = bank?.next ?? { has: 0, needs: 0.1 };
  // No mark yet: nobody launched the coin, or its pair has no price at the moment.
  const marked = needs > 0;
  const full = marked && has >= needs;
  const missing = Math.max(needs - has, 0);
  return (
    <section className="card overflow-hidden">
      <div className="grid gap-x-10 gap-y-6 p-5 sm:p-8 lg:grid-cols-[1fr_auto]">
        <div>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-3">
            <h2 className="font-display text-[28px] leading-[1.13]">Next buy</h2>
            {bank?.coin && (
              <p className="flex h-10 items-center gap-2 whitespace-nowrap rounded-full border border-white/15 px-3.5 text-[16px] font-medium text-white/85">
                <Heart size={18} weight="fill" className="animate-throb text-accent" style={{ animationDuration: full ? "0.5s" : "1.05s" }} /> {full ? "Buying" : "Filling"}
              </p>
            )}
          </div>
          <p className="mt-3 min-h-8 max-w-[56ch] text-[18px] leading-relaxed text-white/70">
            {bank && (!bank.coin ? "Every fee runs in here. At the mark, the heart buys." : full ? "The mark is reached. The heart buys now." : "At the mark, the heart buys by itself.")}
          </p>
        </div>
        <dl className="flex gap-x-10 sm:gap-x-12">
          <Fact name="Ready for it">{bank ? <NumberFlow value={has} format={{ maximumFractionDigits: digits(has) }} suffix={unit(bank)} locales="en-US" /> : "…"}</Fact>
          {bank?.coin && marked && <Fact name="Still missing"><NumberFlow value={missing} format={{ maximumFractionDigits: digits(missing) }} suffix={unit(bank)} locales="en-US" /></Fact>}
        </dl>
      </div>

      <Syringe share={marked ? Math.min(has / needs, 1) : 0} mark={bank?.coin && marked ? `Buys at ${amount(needs)}${unit(bank)}` : bank ? "Buys here" : ""} label={marked ? `${amount(has)} of ${amount(needs)}${unit(bank)} are in` : "The next buy"} lines={bank?.coin && marked ? needs : null} fed={Boolean(bank?.coin)} />

      <div className="grid gap-x-12 gap-y-3 border-t border-white/10 p-5 text-[17px] leading-relaxed text-white/70 sm:px-8 sm:py-7 lg:grid-cols-2">
        <p>The bank keeps every {bank?.coin ? ticker(bank) : "coin"} it buys. All creator fees go into these buys.</p>
        <p>A buy spends all that is there. Only if that would move the price by more than <strong className="font-semibold text-white">25%</strong>, the heart buys less and does the rest later.</p>
      </div>
    </section>
  );
}

function Fact({ name, children }: { name: string; children: React.ReactNode }) {
  return (
    <div className="lg:border-l lg:border-white/10 lg:pl-8">
      <dt className="whitespace-nowrap text-[17px] text-white/70">{name}</dt>
      <dd className="figures mt-3 whitespace-nowrap text-[clamp(1.6rem,2.4vw,2rem)]">{children}</dd>
    </div>
  );
}

/** A syringe on its side. Blood comes in through the tip and pushes the plunger out; a buy pushes it back. */
function Syringe({ share, mark, label, lines, fed }: { share: number; mark: string; label: string; lines: number | null; fed: boolean }) {
  const move = useReducedMotion() ? { duration: 0 } : ({ duration: 1.4, ease: [0.4, 0, 0.2, 1] } as const);
  const at = `${share * MARK * 100}%`;
  return (
    <div className="relative mx-5 mb-9 mt-3 h-[172px] sm:mx-8" role="img" aria-label={label}>
      {/* The vein that feeds it. */}
      <span className={`absolute -left-8 top-[78px] h-[20px] w-[52px] border-y-4 border-[#951627] ${fed ? "bg-[#df2f34]" : "bg-[#20070d]"}`} />
      <span className="absolute left-[16px] top-[66px] h-[44px] w-[20px] bg-[linear-gradient(#fff4ec_30%,#ffdac8_30%_70%,#ffb49d_70%)]" />
      <div className="absolute inset-y-0 left-[36px] right-[19%] sm:right-[17%]">
        {/* The mark. */}
        <span className="absolute bottom-[30px] top-[26px] z-10 w-1 -translate-x-1/2 bg-white" style={{ left: `${MARK * 100}%` }} />
        <span className="absolute top-0 -translate-x-[78%] whitespace-nowrap text-[17px] font-semibold sm:-translate-x-1/2" style={{ left: `${MARK * 100}%` }}>{mark}</span>

        <div className="absolute inset-x-0 bottom-[42px] top-[44px] overflow-hidden border-4 border-[#8a6d66] bg-[#12050a]">
          {/* The rod inside the barrel. */}
          <span className="absolute inset-x-0 top-1/2 h-[26px] -translate-y-1/2 bg-[linear-gradient(#ffdac8_30%,#ffb49d_30%_70%,#ff8470_70%)] opacity-60" />
          <motion.span className="absolute inset-y-0 left-0 block bg-panel" initial={{ width: 0 }} animate={{ width: at }} transition={move}>
            <span className="absolute inset-0 bg-[linear-gradient(#ff8470_4px,#df2f34_4px_40%,#bf1c2b_40%_78%,#951627_78%)]" />
          </motion.span>
          <motion.span className="absolute inset-y-0 block w-[26px]" initial={{ left: 0 }} animate={{ left: at }} transition={move}>
            <span className="absolute inset-0 bg-[linear-gradient(#5a4a4c_25%,#3a2d30_25%_75%,#241a1c_75%)]" />
            <span className="absolute inset-y-0 left-[6px] w-1 bg-black/60" />
            <span className="absolute inset-y-0 right-[6px] w-1 bg-black/60" />
          </motion.span>
          <span className="absolute inset-x-2 top-2 h-1 bg-white/25" />
        </div>

        {/* Graduations. */}
        {Array.from({ length: LINES * 2 + 1 }, (_, i) => (
          <span key={i} className={`absolute bottom-[42px] w-px bg-white/60 ${i % 2 ? "h-[12px]" : "h-[20px]"}`} style={{ left: `${(i / (LINES * 2)) * MARK * 100}%` }} />
        ))}
        {lines !== null && Array.from({ length: LINES + 1 }, (_, i) => (
          <span key={i} className={`absolute bottom-0 -translate-x-1/2 text-[16px] tabular-nums text-white/65 ${i % 2 ? "max-sm:hidden" : ""}`} style={{ left: `${(i / LINES) * MARK * 100}%` }}>
            {amount((i / LINES) * lines)}
          </span>
        ))}

        {/* The flange, the rod outside and the plate a thumb would push. */}
        <span className="absolute -right-[10px] bottom-[28px] top-[30px] w-[12px] bg-[linear-gradient(#fff4ec_30%,#ffdac8_30%_70%,#ffb49d_70%)]" />
        <motion.span className="absolute left-[calc(100%+10px)] top-[74px] block h-[26px] bg-[linear-gradient(#ffdac8_30%,#ffb49d_30%_70%,#ff8470_70%)]" initial={{ width: 8 }} animate={{ width: `${2 + share * 15}%` }} transition={move}>
          <span className="absolute -right-[10px] -top-[22px] h-[70px] w-[12px] bg-[linear-gradient(#fff4ec_30%,#ffdac8_30%_70%,#ffb49d_70%)]" />
        </motion.span>
      </div>
    </div>
  );
}
