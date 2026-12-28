"use client";

import { CaretDown, CaretUp } from "@phosphor-icons/react";
import { useEffect, useMemo, useRef, useState } from "react";
import { DROP } from "@/lib/art";
import { count } from "@/lib/format";
import { useLaunches } from "@/lib/launches";
import { FRAMES, type Frame, type Market, useMarket, useTrending } from "@/lib/market";
import { Belt } from "../Belt";
import { Button } from "../Button";
import { Pixels } from "../Pixels";
import { now, setClock, useMedia } from "./clock";
import { ALL_SPAN, type Column, GRID, HIDES, OUR_SPAN, OURS, THEIR_AGE, THEIR_GRID, THEIR_SPAN, THEIRS, WIDTHS } from "./columns";
import { Chips, Filters, NONE } from "./Filters";
import { anyLine, type Line, ourLine, pick, steady } from "./lines";
import { HIGH, HIGH_SMALL, Row, SmallRow, TINT } from "./Row";
import { Strip } from "./Strip";
import { isFiltered, orderOf, type Sort, TABS, useView, type View } from "./view";

/** Rows on the page at first, and how many more a click brings. */
const ROOM = 100;
/** How long a new coin counts as one that has just come. */
const FRESH_MS = 15_000;

const WORDS: Record<Frame, string> = { "5m": "5 minutes", "1h": "hour", "6h": "6 hours", "24h": "24 hours" };

/** Every coin our node has seen being made, or what all of Solana trades, with every figure there is about it. */
export function Screener() {
  const [view, change] = useView();
  const { tab, frame } = view;
  const wide = useMedia("(min-width: 1024px)");
  const launches = useLaunches();
  if (launches) setClock(launches);
  const [trending, setTrending] = useState<{ frame: Frame; list: Market[] } | null>(null);
  const [room, setRoom] = useState(ROOM);
  const [held, setHeld] = useState(false);
  const shown = useRef<{ view: View | null; mints: string[] }>({ view: null, mints: [] });
  const lasting = useRef(new Map<string, Line>());

  const tabs = useRef<HTMLDivElement>(null);
  // On a phone the tab that a link leads to may stand outside of the picture.
  useEffect(() => {
    const on = tabs.current?.querySelector<HTMLElement>("[aria-pressed=true]");
    if (on) tabs.current!.scrollLeft = on.offsetLeft - (tabs.current!.clientWidth - on.offsetWidth) / 2;
  }, [tab]);

  const everywhere = tab === "trending";
  const known = useMemo(() => new Map(launches?.coins.map((coin) => [coin[3], coin])), [launches]);
  const list = trending?.frame === frame ? trending.list : null;
  const all = everywhere ? (list?.map(({ mint }) => mint) ?? []) : [...known.keys()];
  // What stands on the page comes first.
  const market = useMarket(everywhere ? all : [...new Set([...shown.current.mints.filter((mint) => known.has(mint)), ...all])]);

  const lines = useMemo(() => {
    if (everywhere) return list?.map((coin) => steady(lasting.current, anyLine(market.get(coin.mint) ?? coin, frame))) ?? null;
    return launches?.coins.map((coin) => steady(lasting.current, ourLine(coin, market.get(coin[3]), frame, known))) ?? null;
  }, [everywhere, list, launches, market, frame, known]);
  const listed = useMemo(() => (lines ? pick(lines, view, now()) : null), [lines, view]);

  const order = orderOf(view);
  /** New coins come in on top. */
  const flows = tab === "new" && order?.sort === "age" && order.up;
  // The list holds still under the pointer, so that nobody clicks on the wrong coin.
  const still = held && shown.current.view === view;
  // While new ones flow in there is one row more than there is room for: it slides out below.
  if (listed && !still) shown.current = { view, mints: listed.slice(0, room + (flows ? 1 : 0)).map(({ mint }) => mint) };
  const waiting = still && flows && listed ? Math.max(listed.findIndex(({ mint }) => mint === shown.current.mints[0]), 0) : 0;
  const byMint = useMemo(() => new Map(lines?.map((line) => [line.mint, line])), [lines]);
  const rows = listed ? shown.current.mints.map((mint) => byMint.get(mint)).filter((line) => line !== undefined) : [];

  const high = wide ? HIGH : HIGH_SMALL;
  const One = wide ? Row : SmallRow;
  const heads = `${everywhere ? THEIR_GRID : GRID}`;
  const sortBy = (sort: Sort) => change(order?.sort === sort ? { sort, up: !order.up } : { sort, up: sort === "age" });

  return (
    <>
      {everywhere && <Feed key={frame} frame={frame} onList={setTrending} />}
      <Strip launches={launches} />

      <div className="relative z-20 mt-3 max-lg:has-[[role=dialog]]:z-40 flex flex-wrap items-center gap-x-3 gap-y-2.5">
        <div role="group" aria-label="Which coins" ref={tabs} className="flex gap-0.5 overflow-x-auto rounded-[11px] bg-white/[0.08] p-1 [scrollbar-width:none] max-lg:-mx-[clamp(14px,4.5vw,56px)] max-lg:w-screen max-lg:rounded-none max-lg:px-[clamp(14px,4.5vw,56px)]">
          {TABS.map(([id, name]) => <Choice key={id} on={tab === id} onClick={() => { change({ tab: id, sort: null, up: false }); setRoom(ROOM); }}>{name}</Choice>)}
        </div>
        <div role="group" aria-label="Time frame" className="flex gap-0.5 rounded-[11px] bg-white/[0.08] p-1 lg:ml-auto">
          {FRAMES.map((id) => <Choice key={id} on={frame === id} onClick={() => change({ frame: id })}>{id}</Choice>)}
        </div>
        <div className="max-lg:ml-auto"><Filters view={view} change={change} fits={listed?.length ?? 0} /></div>
      </div>
      <Chips view={view} change={change} />

      <section role="table" aria-label={TABS.find(([id]) => id === tab)![1]} aria-rowcount={listed?.length} className={`card mt-3 overflow-clip rounded-[14px] ${WIDTHS}`}>
        <div role="rowgroup" className="sticky top-[73px] z-10 bg-[#141415] max-lg:hidden">
          <div aria-hidden className={`${heads} h-[25px] items-end text-[13px] leading-none`}>
            <span className="col-span-2" />
            {!everywhere && (
              <div className={`${OUR_SPAN} ${TINT} relative h-full border-b-2 border-blood`}>
                {/* Wider than its columns: it reaches over the empty place above the names. */}
                <p className="absolute bottom-[6px] right-2 flex items-center gap-1.5 whitespace-nowrap text-accent"><Pixels art={DROP} className="h-[13px] w-[10px]" /> Read from blocks by our node, written in Blood</p>
              </div>
            )}
            <p className={`${everywhere ? ALL_SPAN : `${THEIR_SPAN} ml-1`} flex h-full items-center gap-1.5 truncate border-b-2 border-white/20 pl-2.5 text-white/55`}>
              Transactions, volume and traders of the last {WORDS[frame]}
            </p>
          </div>
          <div role="row" className={`${heads} h-[34px] text-[13px] text-white/60`}>
            <span role="columnheader" className="flex items-center justify-center">#</span>
            <span role="columnheader" className="flex items-center gap-3">Coin {waiting > 0 && <span className="font-semibold text-accent">{waiting} new</span>}</span>
            {!everywhere && OURS.map((column) => <Head key={column.id} column={column} order={order} onSort={sortBy} className={TINT} />)}
            {(everywhere ? [THEIR_AGE, ...THEIRS] : THEIRS).map((column) => <Head key={column.id} column={column} order={order} onSort={sortBy} />)}
          </div>
        </div>
        {waiting > 0 && !wide && <p className="sr-only" aria-live="polite">{waiting} new</p>}

        <div onPointerEnter={(event) => setHeld(event.pointerType === "mouse")} onPointerLeave={() => setHeld(false)} className="relative">
          {wide && rows.length > 0 && (
            <ol aria-hidden className="pointer-events-none absolute left-0 top-0 z-[1] w-[30px] text-center text-[13px] tabular-nums text-white/40">
              {rows.slice(0, room).map((_, i) => <li key={i} className="grid h-[52px] place-items-center pt-px">{i + 1}</li>)}
            </ol>
          )}
          {rows.length > 0 && (
            <Belt key={`${tab} ${wide}`} role="rowgroup" order={flows ? undefined : view} top={flows ? rows[0].mint : undefined} high={flows ? Math.min(rows.length, room) * high : undefined}>
              {rows.map((line) => <One key={line.mint} line={line} frame={frame} ours={!everywhere} fresh={flows && launches!.came.has(line.mint) && launches!.at - line.made! < FRESH_MS} />)}
            </Belt>
          )}
          {!listed && <Waiting high={high} />}
          {listed && !rows.length && (
            <div className="grid h-[416px] place-content-center justify-items-center gap-4 border-t border-white/[0.07] px-6 text-center text-[16px] text-white/65">
              <Pixels art={DROP} className="h-[51px] w-[39px]" />
              {isFiltered(view) ? <>No coin here fits all of the filters.<Button look="quiet" onClick={() => change(NONE)}>Clear filters</Button></> : tab === "bonded" ? "None of the coins our node saw being made has left its curve yet." : "No coin belongs here right now."}
            </div>
          )}
        </div>
      </section>

      <div className="mt-3 flex flex-wrap items-center justify-between gap-x-8 gap-y-3 text-[14px] text-white/55">
        <p>{everywhere ? "Every coin on Solana." : "New coins, their age, activity and transactions in blocks: read by our own node, without an RPC."}</p>
        {listed && listed.length > room && <Button look="quiet" onClick={() => setRoom(room + ROOM)}>Show {count(Math.min(ROOM, listed.length - room))} more</Button>}
      </div>
    </>
  );
}

/** Asks for what is trending as long as somebody looks at it. */
function Feed({ frame, onList }: { frame: Frame; onList: (trending: { frame: Frame; list: Market[] }) => void }) {
  const list = useTrending(frame);
  useEffect(() => { if (list) onList({ frame, list }); }, [list, frame, onList]);
  return null;
}

function Choice({ on, onClick, children }: { on: boolean; onClick: () => void; children: React.ReactNode }) {
  return <button type="button" onClick={onClick} aria-pressed={on} className={`h-9 shrink-0 whitespace-nowrap rounded-[8px] px-3 text-[15px] font-semibold transition-colors lg:max-xl:px-2 min-[90rem]:px-3.5 ${on ? "bg-blood text-white" : "text-white/70 hover:bg-white/[0.08] hover:text-white"}`}>{children}</button>;
}

/** The heading of a column. A click sorts by it, a second one turns the order round. */
function Head({ column: { id, name, hint, from, left }, order, onSort, className = "" }: { column: Column; order: { sort: Sort; up: boolean } | null; onSort: (sort: Sort) => void; className?: string }) {
  const on = order?.sort === id;
  // The youngest coin has the smallest age.
  const Arrow = order?.up ? CaretUp : CaretDown;
  return (
    <span role="columnheader" aria-sort={on ? (order.up ? "ascending" : "descending") : undefined} className={`${from ? HIDES[from] : ""} ${className} min-w-0`}>
      <button type="button" onClick={() => onSort(id)} title={hint} className={`flex size-full items-center gap-1 whitespace-nowrap transition-colors focus-visible:-outline-offset-2 ${left ? "justify-start pl-1.5" : "justify-end pr-2"} ${id === "curve" ? "pr-3" : ""} ${on ? "font-semibold text-white" : "hover:text-white"}`}>
        {on && !left && <Arrow size={11} weight="fill" className="shrink-0 text-accent" />}
        {name}
        {on && left && <Arrow size={11} weight="fill" className="shrink-0 text-accent" />}
      </button>
    </span>
  );
}

/** The page before the browser knows which part of the table is wanted. */
export function Before() {
  return (
    <>
      <div className="flex h-[84px] items-center rounded-[16px] bg-black pl-[106px] max-lg:h-[76px]"><h1 className="font-display text-[30px] leading-none">Screener</h1></div>
      <div className="card mt-[68px] overflow-clip rounded-[14px] max-lg:mt-[230px]"><div className="h-[59px] bg-[#141415] max-lg:hidden" /><Waiting /></div>
    </>
  );
}

/** The table before anything has come. */
function Waiting({ high = HIGH }: { high?: number }) {
  return (
    <div aria-hidden>
      {Array.from({ length: 14 }, (_, i) => (
        <div key={i} className="flex items-center gap-3 border-t border-white/[0.07] pl-[30px] max-lg:pl-3" style={{ height: high, opacity: 1 - i * 0.06 }}>
          <span className="size-9 rounded-[8px] bg-well" />
          <span className="grid gap-1.5"><span className="h-3 w-20 bg-well" /><span className="h-2.5 w-32 bg-well" /></span>
        </div>
      ))}
    </div>
  );
}
