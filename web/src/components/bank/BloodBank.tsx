"use client";

import { CaretDown } from "@phosphor-icons/react";
import { useRef, useState } from "react";
import { CircuitView } from "./CircuitView";
import { Fees } from "./Fees";
import { Ledger, type Tab } from "./Ledger";
import { NextBuy } from "./NextBuy";
import { Round } from "./Round";
import { Stock, Waiting } from "./Stock";
import { useBank } from "./use-bank";

const NOTES: [string, string][] = [
  ["Creator fees", "Everything pump.fun paid to the wallet that launched the coin, and what still waits there."],
  ["Bought back", "The coins our own buys brought in. A full bag holds 10 million, one in a hundred of all coins."],
  ["Next buy", "All fees collected so far, less what the buys have spent. In the first hour and a half after the launch, half of the fees went to the node. That part is taken off too."],
  ["Dollars and days", "Dollars are at today's price, also for the fees of last week. A day starts at midnight UTC."],
];

/** The whole page under its title. */
export function BloodBank() {
  const bank = useBank();
  const [tab, setTab] = useState<Tab>("buys");
  const vein = useRef<HTMLDivElement>(null);
  const room = useRef<HTMLElement>(null);
  const ledger = useRef<HTMLElement>(null);

  const look = (wanted: Tab) => {
    setTab(wanted);
    ledger.current?.scrollIntoView({ block: "start", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
  };

  return (
    <div className="grid gap-5">
      <div className="relative grid grid-cols-[minmax(0,1fr)] gap-5 lg:grid-cols-[1.45fr_1fr] lg:grid-rows-[1fr_auto] xl:grid-cols-[1.72fr_1fr]">
        <Fees bank={bank} vein={vein} className="lg:row-span-2" />
        <Stock bank={bank} room={room} onLook={() => look("buys")} />
        <Waiting bank={bank} onLook={() => look("claims")} />
        <CircuitView bank={bank} vein={vein} room={room} />
      </div>
      <NextBuy bank={bank} />
      {bank?.coin && <Ledger bank={bank} tab={tab} onTab={setTab} place={ledger} />}
      {bank && !bank.coin && (
        <section className="card p-5 sm:p-8">
          <h2 className="font-display text-[28px] leading-[1.13]">How the money goes round</h2>
          <div className="mt-8"><Round /></div>
        </section>
      )}
      <details className="group">
        <summary className="ml-1 flex h-12 w-fit list-none items-center gap-3 text-[18px] font-semibold [&::-webkit-details-marker]:hidden">
          How these numbers are calculated <CaretDown size={18} weight="bold" className="transition-transform duration-200 group-open:rotate-180" />
        </summary>
        <div className="card mt-3 p-5 sm:p-8">
          {bank?.coin && <div className="mb-8 border-b border-white/10 pb-8"><Round /></div>}
          <dl className="grid gap-x-12 gap-y-6 lg:grid-cols-2">
            {NOTES.map(([name, says]) => (
              <div key={name}>
                <dt className="text-[18px] font-semibold">{name}</dt>
                <dd className="mt-1 text-[17px] leading-relaxed text-white/70">{says}</dd>
              </div>
            ))}
          </dl>
        </div>
      </details>
    </div>
  );
}
