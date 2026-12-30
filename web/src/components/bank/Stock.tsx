"use client";

import NumberFlow from "@number-flow/react";
import { ArrowDown, LockKey } from "@phosphor-icons/react";
import type { RefObject } from "react";
import type { Bank } from "@/lib/bank-types";
import { Button } from "../Button";
import { coins, COMPACT, digits, ticker, unit } from "./figures";

/** The card the bag hangs in. The heart beats in its lower left corner, so the words stay above it. */
export function Stock({ bank, room, onLook }: { bank: Bank | null; room: RefObject<HTMLElement | null>; onLook: () => void }) {
  const bought = bank?.bought ?? 0;
  // The wallet launched the coin as well, so it may hold coins that no fee has paid for. Those are not the bank's.
  const locked = bank?.locked?.coins ? bank.locked : null;
  const all = (bank?.held ?? 0) + (locked?.coins ?? 0) >= bought * 0.999999;
  return (
    <section ref={room} className="relative min-h-[452px] overflow-hidden rounded-[20px] border border-blood/40 bg-[#20070d] p-5 sm:p-8">
      <div className="w-[46%]">
        <h2 className="text-balance text-[18px] font-semibold leading-snug [overflow-wrap:anywhere] sm:text-[20px]">{bank?.coin ? `${ticker(bank)} bought back` : "Bought back"}</h2>
        <p className="figures mt-3 whitespace-nowrap text-[clamp(2.4rem,3.2vw,2.8rem)]">
          {bank ? <NumberFlow value={bank.bought} format={COMPACT} locales="en-US" /> : "…"}
        </p>
        {bank?.coin ? (
          <>
            {locked && (
              <a href={locked.page} target="_blank" rel="noreferrer" className="group mt-5 flex w-fit items-start gap-2.5 text-[17px] leading-snug transition-colors hover:text-accent">
                <LockKey size={22} weight="fill" className="shrink-0 text-accent" />
                <span className="whitespace-nowrap font-semibold">{coins(locked.coins)} locked<span className="block font-normal text-white/75">{(locked.share * 100).toFixed(1).replace(/\.0$/, "")}% of supply</span></span>
              </a>
            )}
            {bought > 0 && !(locked && all) && (
              <p className="mt-3 text-[17px] leading-snug text-white/85">
                {all ? "Every one of them is still in the bank" : <>Still in the bank <span className="whitespace-nowrap font-semibold text-white">{coins(bank.held + (locked?.coins ?? 0))}</span></>}
              </p>
            )}
            <Button onClick={onLook} look="quiet" className="mt-5">See the buys</Button>
          </>
        ) : (
          bank && <p className="mt-2 text-[17px] leading-snug text-white/85">Every fee buys the coin back. It stays in the bank.</p>
        )}
      </div>
    </section>
  );
}

/** Fees that nobody collected yet. */
export function Waiting({ bank, onLook }: { bank: Bank | null; onLook: () => void }) {
  return (
    <section className="card flex items-center justify-between gap-4 px-5 py-5 sm:px-8 lg:h-[112px] lg:py-0">
      <div>
        <h2 className="text-[17px] text-white/70">Waiting on pump.fun</h2>
        <p className="figures mt-2.5 whitespace-nowrap text-[clamp(1.6rem,2.4vw,2rem)]">
          {bank ? <NumberFlow value={bank.waiting} format={{ maximumFractionDigits: digits(bank.waiting) }} suffix={unit(bank)} locales="en-US" /> : "…"}
        </p>
      </div>
      {bank?.coin && (
        <button type="button" onClick={onLook} className="group flex items-center gap-2 whitespace-nowrap text-[17px] font-semibold text-accent transition-colors hover:text-white">
          Collected <ArrowDown size={18} weight="bold" className="transition-transform group-hover:translate-y-0.5" />
        </button>
      )}
    </section>
  );
}
