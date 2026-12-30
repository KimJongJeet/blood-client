"use client";

import { Check, Copy } from "@phosphor-icons/react";
import Link from "next/link";
import { short } from "@/lib/format";
import { dollars, percent } from "@/lib/money";
import { useMaker } from "@/lib/more";
import { Face } from "../Picture";
import { Look, many, Quiet, useCopy } from "./parts";

const COLUMNS =
  "grid items-center gap-x-3 px-3 sm:px-4 grid-cols-[minmax(0,1fr)_88px_92px] sm:grid-cols-[minmax(0,1.6fr)_110px_124px]";
const BLANK = Array.from({ length: 6 }, (_, i) => i);

/** All tokens launched by this coin's creator wallet, with graduation stats and quick navigation. */
export function DevTokensTab({ mint, maker }: { mint: string; maker: string | null }) {
  const all = useMaker(maker);
  const [copied, copy] = useCopy(maker ?? "");

  if (!maker) {
    return (
      <div className="grid min-h-0 flex-1 place-items-center px-6 py-14 text-center">
        <p className="text-[15px] text-white/60">Creator wallet is unavailable for this coin.</p>
      </div>
    );
  }

  const bondRate = all && all.made > 0 ? Math.round((all.bonded / all.made) * 100) : null;

  return (
    <div className="relative min-h-0 flex-1 basis-0 overflow-y-auto [scrollbar-width:thin]">
      {/* Summary header bar */}
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-white/10 bg-white/[0.02] px-3 py-2 text-[13px] tabular-nums text-white/60 sm:px-4">
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
          <span>
            <span className="font-semibold text-white">{all ? many(all.made) : "-"}</span> launched
          </span>
          <span aria-hidden className="text-white/25">
            ·
          </span>
          <span>
            <span className="font-semibold text-white">{all ? many(all.bonded) : "-"}</span> bonded
            {bondRate !== null && (
              <span className={bondRate >= 25 ? "ml-1 text-up" : "ml-1 text-white/50"}>
                ({bondRate}% bond rate)
              </span>
            )}
          </span>
          <span aria-hidden className="text-white/25">
            ·
          </span>
          <span>
            <span className="font-semibold text-white">{all ? many(all.week) : "-"}</span> this week
          </span>
        </div>

        <div className="flex items-center gap-0.5">
          <button
            type="button"
            onClick={copy}
            aria-label={copied ? "Copied" : `Copy creator address ${maker}`}
            className={`flex h-8 items-center gap-1.5 rounded-[8px] px-2 transition-colors hover:bg-white/10 ${
              copied ? "text-accent" : "text-white/80 hover:text-white"
            }`}
          >
            <span className="font-mono text-[13px]">{short(maker, 4)}</span>
            {copied ? <Check size={14} weight="bold" /> : <Copy size={14} weight="bold" />}
          </button>
          <Look at={maker} />
        </div>
      </div>

      {/* Table header */}
      <div
        className={`${COLUMNS} sticky top-0 z-10 h-10 border-b border-white/10 bg-[#161618] text-[13px] text-white/60`}
      >
        <span>Token</span>
        <span className="text-right">Market Cap</span>
        <span className="text-right">Status</span>
      </div>

      <ul>
        {all
          ? all.coins.map((coin) => {
              const isCurrent = coin.mint === mint;
              const statusText = coin.bonded
                ? "Bonded"
                : coin.curve !== null
                  ? `${percent(coin.curve, false)} curve`
                  : "-";
              return (
                <li
                  key={coin.mint}
                  className={`border-b border-white/[0.06] ${isCurrent ? "bg-blood/[0.08]" : ""}`}
                >
                  <Link
                    href={`/screener/${coin.mint}`}
                    prefetch={false}
                    className={`${COLUMNS} h-[54px] text-[14px] tabular-nums transition-colors hover:bg-white/[0.05] focus-visible:-outline-offset-2`}
                  >
                    <span className="flex min-w-0 items-center gap-2.5">
                      <Face mint={coin.mint} className="size-8 rounded-[8px]" />
                      <span className="min-w-0 leading-[1.25]">
                        <span className="flex items-baseline gap-2">
                          <span className="truncate font-semibold text-white">{coin.symbol}</span>
                          {isCurrent && (
                            <span className="shrink-0 font-mono text-[12px] font-semibold uppercase tracking-[0.03em] text-accent">
                              Current
                            </span>
                          )}
                        </span>
                        <span className="block truncate text-[12px] text-white/50">{coin.name}</span>
                      </span>
                    </span>

                    <span className="truncate text-right font-semibold text-white">
                      <Quiet>{dollars(coin.cap)}</Quiet>
                    </span>

                    <span
                      className={`truncate text-right text-[13px] ${
                        coin.bonded
                          ? "font-semibold text-up"
                          : coin.curve !== null
                            ? "text-white/70"
                            : "text-white/35"
                      }`}
                    >
                      {statusText}
                    </span>
                  </Link>
                </li>
              );
            })
          : BLANK.map((i) => (
              <li
                key={i}
                className={`${COLUMNS} h-[54px] border-b border-white/[0.06] text-[14px] text-white/25`}
              >
                <span>-</span>
                <span className="text-right">-</span>
                <span className="text-right">-</span>
              </li>
            ))}
      </ul>

      {all && all.coins.length === 0 && (
        <p className="px-6 py-14 text-center text-[15px] text-white/60">
          No token launches recorded for this creator yet.
        </p>
      )}
    </div>
  );
}
