"use client";

import { Globe, TelegramLogo, XLogo } from "@phosphor-icons/react";
import Link from "next/link";
import { memo } from "react";
import type { Frame } from "@/lib/market";
import { amount, dollars, percent, price } from "@/lib/money";
import { GRID, HIDES, THEIR_GRID, THEIRS } from "./columns";
import type { Line } from "./lines";
import { now } from "./clock";
import { Age, Beats, CopyMint, Face, Figure, tone, Vein } from "./parts";

/** The height of a row, on a desk and on a phone. */
export const HIGH = 52;
export const HIGH_SMALL = 72;

const hides = Object.fromEntries(THEIRS.map(({ id, from }) => [id, from ? HIDES[from] : ""]));
/** The columns that our node fills are tinted from the heading down to the last row. */
export const TINT = "bg-blood/[0.07]";

/** Figures of up to ten characters step back a size where room is short. */
const LONG = "text-[14px] min-[100rem]:text-[15px]";

type Props = { line: Line; frame: Frame; fresh: boolean; /** Whether our node saw it being made. */ ours: boolean };

/** Draws a part of a row again only when one of these has changed. */
const by = (keys: (keyof Line)[]) => (a: { line: Line; frame?: Frame }, b: { line: Line; frame?: Frame }) => a.frame === b.frame && keys.every((key) => a.line[key] === b.line[key]);

/** One coin on a desk. A row whose figures stay the same is not drawn again. */
export const Row = memo(function Row({ line, frame, fresh, ours }: Props) {
  return (
    <li role="row" className={`relative h-[52px] border-t bg-panel border-white/[0.07] transition-colors [contain-intrinsic-size:auto_52px] [content-visibility:auto] hover:bg-[#1b1b1d] ${fresh ? "animate-fresh" : ""}`}>
      <div className={`${ours ? GRID : THEIR_GRID} h-full text-right text-[15px] tabular-nums`}>
        {/* The place in the list stands before the rows and does not move with them. */}
        <span role="cell" />
        <Who line={line} ours={ours} />
        <Cell className={ours ? TINT : ""}><Age made={line.made} className="font-semibold" /></Cell>
        {ours && (
          <>
            <Cell className={`${TINT} pl-1`}>{line.beats !== null && <Beats bars={line.beats} className="ml-auto h-[22px] w-20" />}</Cell>
            <Cell className={`${TINT} ${HIDES.xl}`}><Figure n={line.named} text={amount(line.named)} /></Cell>
          </>
        )}
        <Theirs line={line} frame={frame} />
      </div>
    </li>
  );
});

const Who = memo(function Who({ line, ours }: { line: Line; ours: boolean }) {
  const { mint, name, symbol, against } = line;
  return (
    <span role="cell" className="flex min-w-0 items-center gap-2.5 pr-2 text-left">
      <Face mint={mint} icon={line.icon} ours={ours} />
      <span className="min-w-0 flex-1">
        <span className="flex items-center">
          <Link href={`/screener/${mint}`} prefetch={false} title={`${name} (${symbol})`} className="min-w-0 truncate font-semibold leading-[20px] after:absolute after:inset-0 focus-visible:outline-none focus-visible:after:outline-2 focus-visible:after:-outline-offset-2 focus-visible:after:outline-white">
            {symbol}
          </Link>
          {against && <span className="ml-1 max-w-[58px] shrink-0 truncate text-[13px] text-white/50">/ {against}</span>}
          <CopyMint mint={mint} className="ml-1 h-5 w-[19px] shrink-0" />
        </span>
        <span className="flex items-center text-[13px] leading-[17px]">
          <span className="mr-1 truncate text-white/50">{name}</span>
          <Ways line={line} />
        </span>
      </span>
    </span>
  );
}, by(["mint", "name", "symbol", "against", "icon", "site", "x", "telegram"]));

/** What comes from Jupiter. */
const Theirs = memo(function Theirs({ line, frame }: { line: Line; frame: Frame }) {
  const { made, buys, sells, bonded, curve } = line;
  const trades = buys === null ? null : buys + (sells ?? 0);
  const young = made !== null && now() - made < 86_400_000;
  return (
    <>
      <Cell className={LONG}><Figure n={line.price} text={price(line.price)} /></Cell>
      <Cell key={`txs ${frame}`} className="relative">
        <Figure n={trades} text={amount(trades)} className={trades ? "" : "text-white/40"} />
        <Sides buys={buys} sells={sells} />
      </Cell>
      <Cell key={`volume ${frame}`}><Figure n={line.volume} text={dollars(line.volume)} className={line.volume ? "" : "text-white/40"} /></Cell>
      <Cell key={`traders ${frame}`} className={hides.traders}><Figure n={line.traders} text={amount(line.traders)} className={line.traders ? "" : "text-white/40"} /></Cell>
      <Change n={line["5m"]} />
      <Change n={line["1h"]} same={young ? line["5m"] : null} />
      <Change n={line["6h"]} same={young ? line["1h"] : null} className={hides["6h"]} />
      <Change n={line["24h"]} same={young ? line["6h"] : null} />
      <Cell><Figure n={line.liquidity} text={dollars(line.liquidity)} /></Cell>
      <Cell><Figure n={line.cap} text={dollars(line.cap)} className="font-semibold" /></Cell>
      <Cell className={hides.holders}><Figure n={line.holders} text={amount(line.holders)} /></Cell>
      <Cell className={hides.top}><Share n={line.top} /></Cell>
      <Cell className={hides.dev}><Share n={line.dev} /></Cell>
      <Cell className={`${hides.curve} relative !pr-3`}>
        {bonded !== null ? <span className="font-semibold text-accent">Bonded</span> : <span className={curve === null ? "text-white/30" : ""}>{percent(curve, false)}</span>}
        {(curve !== null || bonded !== null) && <Vein share={bonded === null ? curve! : 100} className="absolute bottom-[6px] right-3" />}
      </Cell>
    </>
  );
}, by(["made", "price", "buys", "sells", "volume", "traders", "5m", "1h", "6h", "24h", "liquidity", "cap", "holders", "top", "dev", "bonded", "curve"]));

function Cell({ className = "", children }: { className?: string; children: React.ReactNode }) {
  return <span role="cell" className={`flex min-w-0 flex-col justify-center whitespace-nowrap pr-2 ${className}`}>{children}</span>;
}

/** How much a price has changed. A coin younger than the time says the `same` again, and that steps back. */
function Change({ n, same = null, className = "" }: { n: number | null; same?: number | null; className?: string }) {
  return <Cell className={`${className} ${LONG} ${tone(n)} ${n !== null && n === same ? "opacity-45" : ""}`}>{percent(n)}</Cell>;
}

const Share = ({ n }: { n: number | null }) => <span className={n === null ? "text-white/30" : "text-white/75"}>{percent(n, false)}</span>;

/** Buys against sells. */
function Sides({ buys, sells }: { buys: number | null; sells: number | null }) {
  const all = (buys ?? 0) + (sells ?? 0);
  return (
    <span title={all ? `${amount(buys)} buys, ${amount(sells)} sells` : undefined} className="absolute inset-x-2 bottom-[7px] z-10 flex h-[3px] gap-px">
      {all > 0 ? (
        <>
          {buys! > 0 && <span className="bg-up" style={{ flexGrow: buys! }} />}
          {sells! > 0 && <span className="bg-down" style={{ flexGrow: sells! }} />}
        </>
      ) : <span className="flex-1 bg-white/10" />}
    </span>
  );
}

const WAYS = [["site", Globe, "Website"], ["x", XLogo, "X"], ["telegram", TelegramLogo, "Telegram"]] as const;

/** Where the coin is at home, as far as its maker says. */
function Ways({ line }: { line: Line }) {
  return WAYS.map(([key, Icon, where]) => line[key] && (
    <a key={key} href={line[key]} target="_blank" rel="noreferrer nofollow" title={where} aria-label={`${line.symbol} on ${where === "Website" ? "its website" : where}`} className="relative z-10 grid h-[17px] w-[18px] shrink-0 place-items-center text-white/55 transition-colors hover:text-white">
      <Icon size={13} weight="bold" />
    </a>
  ));
}

/** One coin on a phone, in two lines. */
export const SmallRow = memo(function SmallRow({ line, frame, fresh, ours }: Props) {
  const { mint, name, symbol, against, made, beats, cap, volume } = line;
  return (
    <li className={`relative h-[72px] border-t border-white/[0.07] [contain-intrinsic-size:auto_72px] [content-visibility:auto] active:bg-white/[0.06] ${fresh ? "animate-fresh" : ""}`}>
      <Link href={`/screener/${mint}`} prefetch={false} className="grid h-full grid-cols-[40px_minmax(0,1fr)_auto] items-center gap-x-3 px-3 text-[15px] tabular-nums">
        <Face mint={mint} icon={line.icon} ours={ours} className="size-10" />
        <span className="min-w-0">
          <span className="flex items-baseline gap-1.5">
            <span className="max-w-[60%] shrink-0 truncate text-[16px] font-semibold">{symbol}</span>
            {against && <span className="shrink-0 text-[13px] text-white/50">/ {against}</span>}
            <Age made={made} className="shrink-0 text-[14px] text-accent" />
            {beats !== null && <span className="min-w-0 flex-1 truncate text-[14px] text-white/45">{name}</span>}
          </span>
          <span className="mt-1 flex h-[22px] items-center gap-2.5 text-[14px] text-white/60">
            {beats !== null ? <Beats bars={beats} className="h-[22px] w-20 shrink-0" /> : <span className="truncate">{name}</span>}
            <span key={frame} className="shrink-0">Vol <Figure n={volume} text={dollars(volume)} className="text-white/85" /></span>
          </span>
        </span>
        <span className="text-right">
          <Figure n={cap} text={dollars(cap)} className="block text-[16px] font-semibold" />
          <span className={`mt-1 block ${tone(line[frame])}`}>{percent(line[frame])}</span>
        </span>
      </Link>
    </li>
  );
});
