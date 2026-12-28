"use client";

import { Flame } from "@phosphor-icons/react";
import { useReducedMotion } from "motion/react";
import Link from "next/link";
import { memo, useState } from "react";
import { plain } from "@/lib/format";
import { type Market, useTrending } from "@/lib/market";
import { percent } from "@/lib/money";
import { iconOf } from "./lines";
import { Face, tone } from "./parts";

/** Coins in the line, and the seconds that one of them takes to pass. */
const [MOST, PASSES] = [20, 5];

/** The frame, which is there before the coins are, so that nothing below it moves when they come. */
export const TICKER = "card mt-3 flex h-11 items-center overflow-hidden rounded-[11px] max-lg:h-10";

/** The coins that are traded most in the last hour, in one line that moves slowly and stands still under the pointer. */
export const Ticker = memo(function Ticker() {
  const latest = useTrending("1h");
  const calm = useReducedMotion();
  const [held, setHeld] = useState(false);
  const [order, setOrder] = useState(latest);
  // Places are given anew when the line begins again. Where it does not move at all, whenever nobody points at it.
  if (latest && latest !== order && (!order || (calm && !held))) setOrder(latest);
  const live = new Map(latest?.map((coin) => [coin.mint, coin]));
  const coins = order?.slice(0, MOST).map((coin) => live.get(coin.mint) ?? coin);

  return (
    <section aria-label="Trending in the last hour" onPointerEnter={() => setHeld(true)} onPointerLeave={() => setHeld(false)} className={TICKER}>
      <h2 className="flex h-full shrink-0 items-center gap-1.5 border-r border-white/10 pl-3 pr-2.5 text-[14px] font-semibold sm:pl-3.5 sm:pr-3">
        <Flame size={17} weight="fill" className="text-accent" />
        <span className="max-sm:sr-only">Trending</span>
      </h2>
      {/* It can be pushed along by hand, too. */}
      <div className="h-full min-w-0 flex-1 overflow-x-auto [mask-image:linear-gradient(90deg,transparent,#000_28px,#000_calc(100%-36px),transparent)] [scrollbar-width:none]">
        {coins && (
          <div
            onAnimationIteration={() => setOrder(latest)}
            style={{ animationDuration: `${coins.length * PASSES}s` }}
            className="flex h-full w-max min-w-[200%] animate-[wave_100s_linear_infinite] focus-within:[animation-play-state:paused] hover:[animation-play-state:paused] active:[animation-play-state:paused]"
          >
            <Coins coins={coins} />
            {/* The same once more: when the first has gone by, this one stands where it stood. */}
            <Coins coins={coins} again />
          </div>
        )}
      </div>
    </section>
  );
});

function Coins({ coins, again = false }: { coins: Market[]; again?: boolean }) {
  return (
    <ol aria-hidden={again || undefined} className={`flex flex-1 justify-around ${again ? "motion-reduce:hidden" : ""}`}>
      {coins.map((coin, i) => {
        const { mint, name } = coin;
        const symbol = plain(coin.symbol, 14) || "?";
        const hour = coin.stats["1h"].change;
        return (
          <li key={mint}>
            <Link href={`/screener/${mint}`} prefetch={false} tabIndex={again ? -1 : undefined} title={plain(name, 60)} className="flex h-full items-center gap-2 px-3 text-[14px] tabular-nums transition-colors hover:bg-white/[0.08] focus-visible:-outline-offset-2">
              <span className="text-white/45">#{i + 1}</span>
              <Face mint={mint} icon={iconOf(coin)} ours={/pump/i.test(coin.launchpad ?? "") || mint.endsWith("pump")} className="size-[22px] !rounded-[6px]" />
              <span className="whitespace-nowrap font-semibold">{symbol}</span>
              <span className={`min-w-[50px] ${tone(hour)}`}>{percent(hour)}</span>
            </Link>
          </li>
        );
      })}
    </ol>
  );
}
