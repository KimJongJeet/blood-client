"use client";

import { ArrowUpRight } from "@phosphor-icons/react";
import Link from "next/link";
import { useRef } from "react";
import { elsewhere } from "@/lib/block";
import { short } from "@/lib/format";
import { calledOwn } from "@/lib/launchpad-form";
import { age, amount, percent } from "@/lib/money";
import type { Round, Rounds as All } from "@/lib/rounds-read";
import { Gathering, HIGH } from "@/lib/rounds-scene";
import { usePixels } from "@/lib/use-pixels";
import { SolMark } from "../icons/BrandIcons";
import { Face } from "../Picture";
import { Look, many, useNow } from "./parts";

const COLUMNS = "grid items-center gap-x-2 px-3 grid-cols-[62px_minmax(0,1fr)_minmax(0,1.3fr)_34px] @min-[600px]:gap-x-3 @min-[600px]:px-4 @min-[600px]:grid-cols-[minmax(0,0.8fr)_minmax(0,0.9fr)_minmax(0,1.3fr)_minmax(190px,1.2fr)]";
const PIXEL = 3;
const FRESH_MS = 10_000;

/** What the tab is called. */
export const roundsName = ({ fees }: All) => (fees === "burn" ? "Burns" : "Payouts");

/** What the fees of a coin have done so far: burned coins or paid holders, round by round, and how far the next round is. */
export function Rounds({ mint, all }: { mint: string; all: All }) {
  const now = useNow();
  const { burn, rounds, wallet } = all;
  const most = Math.max(...rounds.map((round) => round.amount), 0) || 1;
  const symbol = burn ? called(burn) : "";
  return (
    <div className="@container relative min-h-0 flex-1 basis-0 overflow-y-auto [scrollbar-width:thin]">
      <div className="flex flex-col gap-x-6 border-b border-white/10 @min-[600px]:flex-row @min-[600px]:items-end">
        <div className="flex min-w-0 flex-1 items-center gap-3 self-stretch px-3 py-2.5 @min-[600px]:pl-4 @min-[600px]:pr-0">
          {burn ? <Burned mint={mint} burn={burn} /> : <Paid all={all} />}
        </div>
        <Next all={all} />
      </div>
      <div className={`${COLUMNS} sticky top-0 z-10 h-9 border-b border-white/10 bg-[#161618] text-[14px] text-white/60`}>
        <span>Time</span>
        <span className="text-right">{burn ? "Spent" : "Paid"}</span>
        <span className="text-right">{burn ? "Burned" : "Holders"}</span>
        <span className="pr-2 text-right @max-[600px]:hidden">Transaction</span>
      </div>
      <ul>
        {rounds.map((round) => (
          <li key={round.at} className="relative border-b border-white/[0.06]">
            {burn && <span aria-hidden className="absolute inset-y-0 left-0 bg-blood/[0.13]" style={{ width: `${(round.amount / most) * 100}%` }} />}
            <div className={`${COLUMNS} relative h-[42px] text-[15px] tabular-nums transition-colors hover:bg-white/[0.05] ${now - round.at < FRESH_MS ? "animate-fresh" : ""}`}>
              <time dateTime={new Date(round.at).toISOString()} title={new Date(round.at).toLocaleString()} className="truncate text-white/65">
                {age((now - round.at) / 1000)}<span className="@max-[600px]:hidden"> ago</span>
              </time>
              <span className="flex min-w-0 items-center justify-end gap-1.5">
                <SolMark size={12} className="shrink-0" />
                {sols(burn ? round.sol : round.amount)}
              </span>
              <span className="truncate text-right font-semibold">
                {burn ? <>{amount(round.amount)} <span className="font-normal text-white/60">{symbol}</span></> : many(round.holders)}
              </span>
              <Sent round={round} wallet={wallet} />
            </div>
          </li>
        ))}
      </ul>
      {!rounds.length && <p className="px-6 py-10 text-center text-[16px] text-white/65">The first {burn ? "burn" : "payout"} comes when {amount(all.of)} SOL of fees has gathered.</p>}
    </div>
  );
}

const called = ({ mint, symbol }: { mint: string; symbol: string }) => calledOwn(symbol, short(mint, 4));
/** SOL with their cents, so that rounds of about the same size stand under each other. */
const sols = (n: number) => (n >= 0.01 && n < 1000 ? n.toFixed(2) : amount(n));
const LARGE = "text-[20px] @min-[800px]:text-[22px] font-semibold leading-[1.25] tracking-tight tabular-nums";
const SMALL = "text-[15px] leading-[1.35] text-white/65";

function Burned({ mint, burn }: { mint: string; burn: NonNullable<All["burn"]> }) {
  const face = <Face mint={burn.mint} className="size-11 rounded-full border border-white/20" />;
  return (
    <>
      {burn.mint === mint ? face : <Link href={`/screener/${burn.mint}`} prefetch={false} title={burn.name || called(burn)} className="rounded-full">{face}</Link>}
      <p className="min-w-0">
        <span className={`block ${LARGE}`}>{burn.burned ? <>{amount(burn.burned)} {called(burn)} burned</> : <>Burns {called(burn)}</>}</span>
        {burn.burned > 0 && <span className={`block ${SMALL}`}>{burn.share !== null && <>{percent(burn.share, false)} of all coins, </>}bought for {amount(burn.sol)} SOL</span>}
      </p>
    </>
  );
}

function Paid({ all: { paid } }: { all: All }) {
  return (
    <p className="min-w-0">
      <span className={`block ${LARGE}`}>{paid?.sol ? <>{amount(paid.sol)} SOL paid to {many(paid.holders)} {paid.holders === 1 ? "holder" : "holders"}</> : "Pays its holders"}</span>
      <span className={`block ${SMALL}`}>Every wallet that holds the coin is paid by its share. Pools, locks and multisig wallets get none.</span>
    </p>
  );
}

/** How much is there for the next round, as a number and as blood in a tube. */
function Next({ all }: { all: All }) {
  const { fees, gathered, of, rounds } = all;
  const scene = useRef<Gathering>(null);
  const known = useRef(0);
  if (gathered !== null) known.current = Math.min(gathered / of, 1);
  const canvas = usePixels(PIXEL, 12, (field, seconds) => {
    if (scene.current?.width !== field.width) scene.current = new Gathering(field.width, fees, rounds.length > 0);
    scene.current.paint(field, seconds, known.current, rounds[0]?.at ?? 0);
  });
  return (
    <div className="relative shrink-0 overflow-hidden @min-[600px]:w-[52%] @min-[600px]:max-w-[520px]" style={{ height: HIGH * PIXEL }}>
      <canvas ref={canvas} aria-hidden className="absolute left-0 top-0 [image-rendering:pixelated]" />
      <p className="absolute left-0 top-[14px] whitespace-nowrap text-[15px] leading-5 text-white/65 @max-[600px]:left-3">
        Next {fees === "burn" ? "burn" : "payout"}: <span className="font-semibold tabular-nums text-white">{amount(gathered)}</span> of {amount(of)} SOL
      </p>
    </div>
  );
}

const LINK = "inline-flex h-[34px] items-center gap-1.5 rounded-[9px] px-2 text-[14px] transition-colors hover:bg-white/10 hover:text-white";

/** The transactions of a round. All of a payment to very many are in the wallet that has sent them. */
function Sent({ round: { signatures: [first, second], more }, wallet }: { round: Round; wallet: string | null }) {
  if (!first) return <span className="text-right text-white/35">-</span>;
  const others = more ? wallet && elsewhere("address", wallet) : second && elsewhere("tx", second);
  return (
    <span className="flex items-center justify-end">
      <span className="flex @max-[600px]:hidden">
        <a href={elsewhere("tx", first)} target="_blank" rel="noreferrer" title="Open transaction in Blood Explorer" className={`${LINK} font-mono text-white/80`}>
          {short(first, 4)}<ArrowUpRight size={15} weight="bold" className="text-white/60" />
        </a>
        {others && <a href={others} target="_blank" rel="noreferrer" title={more ? "All of them in Blood Explorer" : "Open the second transaction in Blood Explorer"} className={`${LINK} text-white/65`}>+{many(more + 1)}</a>}
      </span>
      <span className="@min-[600px]:hidden"><Look at={first} kind="tx" /></span>
    </span>
  );
}
