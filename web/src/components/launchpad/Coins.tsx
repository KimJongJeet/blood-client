"use client";

import { MagnifyingGlass } from "@phosphor-icons/react";
import { useRef, useState } from "react";
import { count } from "@/lib/format";
import { useLaunchpad } from "@/lib/launchpad";
import { gaps, shown, type Sort, SORTS } from "@/lib/launchpad-read";
import { CoinCard, Empty } from "./CoinCard";

/** From so many coins on it is worth looking for one by its name. */
const SEARCHED = 12;

/** Every coin of the launchpad. */
export function Coins() {
  const page = useLaunchpad();
  const [sort, setSort] = useState<Sort>("new");
  const [words, setWords] = useState("");
  // The cards keep their places as long as the pointer is among them, or nobody could hit one.
  const [held, setHeld] = useState(false);
  const places = useRef(new Map<string, number>());

  const all = page ? page.coins.length + (page.ours ? 1 : 0) : 0;
  const cards = page ? shown(page, sort, words) : [];
  const place = ({ mint }: { mint: string }) => places.current.get(mint) ?? Infinity;
  if (held) cards.sort((a, b) => place(a) - place(b) || 0);
  else places.current = new Map(cards.map(({ mint }, i) => [mint, i]));
  const [phone, tablet, desktop] = words ? [0, 0, 0] : gaps(cards.length);

  return (
    <section id="coins" aria-label="Coins" className="wrap scroll-mt-[61px] pt-5">
      <div className="flex flex-wrap items-center gap-x-5 gap-y-3">
        <h2 className="font-display text-[28px] leading-none">Coins <span className="ml-1 text-white/45">{all > 0 && count(all)}</span></h2>
        {all >= SEARCHED && (
          <label className="pixel-box flex h-11 items-center gap-2.5 px-3.5 focus-within:[--edge:#df2f34] max-sm:order-last max-sm:w-full sm:ml-3 sm:w-[260px]">
            <MagnifyingGlass size={19} weight="bold" aria-hidden className="shrink-0 text-white/60" />
            <input value={words} onChange={(event) => setWords(event.target.value)} aria-label="Find a coin" placeholder="Name or address" spellCheck={false} autoComplete="off" className="h-full w-0 min-w-0 flex-1 bg-transparent text-[17px] text-bone outline-none placeholder:text-white/50" />
          </label>
        )}
        <div className="flex gap-2.5 sm:ml-auto">
          {SORTS.map(([key, name]) => (
            <button key={key} type="button" aria-pressed={sort === key} onClick={() => setSort(key)} className="pixel-box h-11 px-3.5 text-[17px] font-semibold text-white/75 transition-colors hover:text-white aria-pressed:text-white aria-pressed:[--edge:#df2f34] aria-pressed:[--fill:#6e1021] sm:px-4">
              {name}
            </button>
          ))}
        </div>
      </div>
      <ul onPointerEnter={() => setHeld(true)} onPointerLeave={() => setHeld(false)} className="mt-4 grid grid-cols-2 gap-3 sm:gap-4 md:grid-cols-3 lg:grid-cols-5">
        {cards.map((coin) => <li key={coin.mint} className="grid min-w-0 grid-cols-[minmax(0,1fr)]"><CoinCard coin={coin} /></li>)}
        {Array.from({ length: Math.max(phone, tablet, desktop) }, (_, i) => (
          <Empty key={i} className={`${i < phone ? "" : "max-md:hidden"} ${i < tablet ? "" : "md:max-lg:hidden"} ${i < desktop ? "" : "lg:hidden"}`} />
        ))}
      </ul>
      {words && !cards.length && <p className="py-10 text-[18px] text-white/75">There is no such coin.</p>}
    </section>
  );
}
