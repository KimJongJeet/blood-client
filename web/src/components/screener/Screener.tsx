"use client";

import { CaretDown, CaretUp, Star } from "@phosphor-icons/react";
import { useEffect, useMemo, useRef, useState } from "react";
import { DROP } from "@/lib/art";
import { count } from "@/lib/format";
import { useLaunches } from "@/lib/launches";
import { FRAMES, type Frame, type Market, useMarket, useTrending } from "@/lib/market";
import { useWatched } from "@/lib/watch";
import { Belt } from "../Belt";
import { Button } from "../Button";
import { Pixels } from "../Pixels";
import { now, setClock, useMedia } from "./clock";
import { ALL_SPAN, type Column, GRID, marketColumns, OUR_SPAN, OURS, THEIR_AGE, THEIR_GRID, THEIR_SPAN, WIDTHS } from "./columns";
import { Chips, Filters, NONE } from "./Filters";
import { anyLine, type Line, ourLine, pick, starLine, steady } from "./lines";
import { QuickBuyControl, QuickBuyToast } from "./QuickBuy";
import { HIGH, HIGH_SMALL, Row, SmallRow, TINT } from "./Row";
import { nextSort } from "./sort-cycle";
import { Strip } from "./Strip";
import { Ticker, TICKER } from "./Ticker";
import { isFiltered, isOurs, orderOf, type Sort, type Tab, TABS, useView, type View } from "./view";

/** Rows on the page at first, and how many more a click brings. */
const ROOM = 50;
/** How long a new coin counts as freshly launched. */
const FRESH_MS = 15_000;
/** Where the new coins are not shown, somebody only has to know how many there are. */
const SELDOM = 5_000;

/** Pixel art shown when the watchlist is empty. */
const STAR = `
........8........
........8........
.......898.......
.......898.......
......89888......
......8a888......
8888888a888888887
.89aaaa988888887.
..89a9888888877..
...89888888877...
....888888877....
...88888888877...
...89888788877...
..8988877788877..
..88877...78877..
.8877.......7877.
.77...........77.`;

const WORDS: Record<Frame, string> = { "5m": "5 minutes", "1h": "hour", "6h": "6 hours", "24h": "24 hours" };

/** Live Blood screener: node-indexed launches, Solana trending & watchlist, with one-click Quick Buy. */
export function Screener() {
  const [view, change] = useView();
  const { tab, frame } = view;
  const wide = useMedia("(min-width: 48rem)");
  const ours = isOurs(tab);
  const launches = useLaunches(frame, ours ? undefined : SELDOM);
  const watched = useWatched();
  if (launches) setClock(launches);
  const [trending, setTrending] = useState<{ frame: Frame; list: Market[] } | null>(null);
  const [room, setRoom] = useState(ROOM);
  const [held, setHeld] = useState(false);
  const shown = useRef<{ view: View | null; mints: string[] }>({ view: null, mints: [] });
  const lasting = useRef(new Map<string, Line>());

  const tabs = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const on = tabs.current?.querySelector<HTMLElement>("[aria-pressed=true]");
    if (on) tabs.current!.scrollLeft = on.offsetLeft - (tabs.current!.clientWidth - on.offsetWidth) / 2;
  }, [tab]);

  const drawn = tab !== "new";
  const still = held && shown.current.view === view;
  const known = useMemo(() => new Map(launches?.coins.map((coin) => [coin[3], coin])), [launches]);
  const list = trending?.frame === frame ? trending.list : null;
  const starred = useMemo(() => (still ? [...new Set([...watched, ...shown.current.mints])] : watched), [watched, still]);
  const all = ours ? [...known.keys()] : tab === "trending" ? (list?.map(({ mint }) => mint) ?? []) : [...starred];
  // The list tells of its own coins as long as it is what stands here. Of all the others only those are asked for that somebody can see.
  const market = useMarket(all, tab === "watchlist" ? all : shown.current.mints.filter((mint) => !ours || !launches?.there.has(mint)));

  const lines = useMemo(() => {
    const keep = (line: Line) => steady(lasting.current, line);
    if (tab === "watchlist") return starred.map((mint) => keep(starLine(mint, market.get(mint), frame, known)));
    if (tab === "trending") return list?.map((coin) => keep(anyLine(market.get(coin.mint) ?? coin, frame))) ?? null;
    return launches?.coins.map((coin) => keep(ourLine(coin, market.get(coin[3]), frame, known))) ?? null;
  }, [tab, starred, list, launches, market, frame, known]);
  const listed = useMemo(() => (lines ? pick(lines, view, now()) : null), [lines, view]);

  const order = orderOf(view);
  const flows = tab === "new" && order?.sort === "age" && order.up;
  if (listed && !still) shown.current = { view, mints: listed.slice(0, room + (flows ? 1 : 0)).map(({ mint }) => mint) };
  const waiting = still && flows && listed ? Math.max(listed.findIndex(({ mint }) => mint === shown.current.mints[0]), 0) : 0;
  const byMint = useMemo(() => new Map(lines?.map((line) => [line.mint, line])), [lines]);
  const rows = listed ? shown.current.mints.map((mint) => byMint.get(mint)).filter((line) => line !== undefined) : [];

  const high = wide ? HIGH : HIGH_SMALL;
  const One = wide ? Row : SmallRow;
  const heads = ours ? GRID : THEIR_GRID;
  const marketCols = useMemo(() => marketColumns(frame, drawn), [frame, drawn]);
  const defaultOrder = orderOf({ ...view, sort: null, up: false });
  const sortBy = (sort: Sort) => change(nextSort(view, defaultOrder, sort));
  const open = (nextTab: Tab) => {
    change({ tab: nextTab, sort: null, up: false });
    setRoom(ROOM);
  };

  return (
    <>
      {tab === "trending" && <Feed key={frame} frame={frame} onList={setTrending} />}
      <Strip launches={launches} />
      <Ticker />

      {/* Top toolbar: tabs | timeframe | Quick Buy SOL control | Filters */}
      <div className="relative z-20 mt-3 flex flex-wrap items-center gap-x-2.5 gap-y-2.5 max-lg:has-[[role=dialog]]:z-40">
        <div
          role="group"
          aria-label="Which coins"
          ref={tabs}
          className="flex gap-0.5 overflow-x-auto rounded-[11px] bg-white/[0.08] p-1 [scrollbar-width:none] max-lg:-mx-[clamp(14px,4.5vw,56px)] max-lg:w-screen max-lg:rounded-none max-lg:px-[clamp(14px,4.5vw,56px)] max-lg:[mask-image:linear-gradient(to_right,black_88%,transparent)]"
        >
          {TABS.map(([id, name]) => (
            <Choice key={id} on={tab === id} onClick={() => open(id)}>
              {id === "watchlist" ? (
                <>
                  <Star size={15} weight={watched.length ? "fill" : "bold"} />
                  <span className="lg:max-xl:sr-only">{name}</span>
                  {watched.length > 0 && <span className="tabular-nums opacity-75">{watched.length}</span>}
                </>
              ) : (
                name
              )}
            </Choice>
          ))}
        </div>

        <div className="flex flex-wrap items-center gap-2 max-lg:w-full max-lg:justify-between lg:ml-auto">
          <div role="group" aria-label="Time frame" className="flex gap-0.5 rounded-[11px] bg-white/[0.08] p-1">
            {FRAMES.map((id) => (
              <Choice key={id} on={frame === id} subtle onClick={() => change({ frame: id })}>
                {id}
              </Choice>
            ))}
          </div>

          <div className="flex items-center gap-2">
            <QuickBuyControl />
            <Filters view={view} change={change} fits={listed?.length ?? 0} />
          </div>
        </div>
      </div>

      <Chips view={view} change={change} />

      <section
        role="table"
        aria-label={TABS.find(([id]) => id === tab)![1]}
        aria-rowcount={listed?.length}
        data-ours={ours || undefined}
        data-frame={frame}
        className={`card mt-3 overflow-clip rounded-[14px] ${WIDTHS}`}
      >
        <div role="rowgroup" className="sticky top-[61px] z-10 bg-[#141415] max-md:hidden">
          <div aria-hidden className={`${heads} h-[26px] items-end text-[12px] leading-none`}>
            <span className="col-span-2" />
            {ours && (
              <div className={`${OUR_SPAN} ${TINT} relative h-full border-b-2 border-blood`}>
                <p className="absolute bottom-[6px] right-2 flex items-center gap-1.5 whitespace-nowrap font-medium text-accent">
                  <Pixels art={DROP} className="h-[12px] w-[9px]" /> Read from blocks in Blood
                </p>
              </div>
            )}
            <p
              className={`${
                ours ? `${THEIR_SPAN} ml-1` : ALL_SPAN
              } flex h-full items-center truncate border-b-2 border-white/15 pl-2.5 text-white/50`}
            >
              Market, net flow &amp; audit · {WORDS[frame]} window
            </p>
          </div>
          <div role="row" className={`${heads} h-[34px] text-[12.5px] font-medium text-white/55`}>
            <span role="columnheader" className="flex items-center justify-center">
              #
            </span>
            <span role="columnheader" className="flex items-center gap-3">
              Coin {waiting > 0 && <span className="font-semibold text-accent">{waiting} new</span>}
            </span>
            {ours && OURS.map((column) => <Head key={column.id} column={column} order={order} onSort={sortBy} className={TINT} />)}
            {(ours ? marketCols : [THEIR_AGE, ...marketCols]).map((column) => (
              <Head key={column.id} column={column} order={order} onSort={sortBy} />
            ))}
          </div>
        </div>

        {waiting > 0 && !wide && (
          <p className="sr-only" aria-live="polite">
            {waiting} new
          </p>
        )}

        <div
          onPointerEnter={(event) => setHeld(event.pointerType === "mouse")}
          onPointerLeave={() => setHeld(false)}
          className="relative overflow-clip"
        >
          {wide && rows.length > 0 && (
            <ol
              aria-hidden
              className="pointer-events-none absolute left-0 top-0 z-[1] w-[32px] text-center text-[12.5px] tabular-nums text-white/35"
            >
              {rows.slice(0, room).map((_, i) => (
                <li key={i} className="grid h-[60px] place-items-center pt-px">
                  {i + 1}
                </li>
              ))}
            </ol>
          )}
          {rows.length > 0 && (
            <Belt
              key={`${tab} ${wide}`}
              role="rowgroup"
              order={flows ? undefined : view}
              top={flows ? rows[0].mint : undefined}
              high={flows ? Math.min(rows.length, room) * high : undefined}
            >
              {rows.map((line) => (
                <One
                  key={line.mint}
                  line={line}
                  frame={frame}
                  ours={ours}
                  drawn={drawn}
                  fresh={flows && launches!.came.has(line.mint) && launches!.at - line.made! < FRESH_MS}
                />
              ))}
            </Belt>
          )}
          {!listed && <Waiting />}
          {listed && !rows.length && (
            <div className="grid h-[416px] place-content-center justify-items-center gap-4 border-t border-white/[0.07] px-6 text-center text-[16px] text-white/65">
              {tab === "watchlist" && !watched.length ? (
                <>
                  <Pixels art={STAR} className="h-[51px] w-[51px]" />
                  <p className="max-w-[40ch] text-pretty">
                    <span className="mb-1 block font-display text-[21px] text-bone">No coin has your star yet</span>
                    Mark a coin with the star beside its name, in this list or on its page, and you find it here from then on.
                  </p>
                  <Button look="quiet" onClick={() => open("new")}>
                    Look at new coins
                  </Button>
                </>
              ) : (
                <>
                  <Pixels art={DROP} className="h-[51px] w-[39px]" />
                  {isFiltered(view) ? (
                    <>
                      No coin here fits all of the filters.
                      <Button look="quiet" onClick={() => change(NONE)}>
                        Clear filters
                      </Button>
                    </>
                  ) : tab === "bonded" ? (
                    "None of the coins our node saw being made has left its curve yet."
                  ) : (
                    "No coin belongs here right now."
                  )}
                </>
              )}
            </div>
          )}
        </div>
      </section>

      <div className="mt-3 flex flex-wrap items-center justify-between gap-x-8 gap-y-3 text-[13.5px] text-white/50">
        <p>
          {ours
            ? "New coins, age, 2m block pulse and live counts: Blood-first from our P2P node with fallback on cold paths. Quick buy takes 0% Blood fee."
            : tab === "trending"
              ? "Every active coin on Solana. Quick buy takes 0% Blood fee."
              : "Your starred coins, saved locally in this browser."}
        </p>
        {listed && listed.length > room && (
          <Button look="quiet" onClick={() => setRoom(room + ROOM)}>
            Show {count(Math.min(ROOM, listed.length - room))} more
          </Button>
        )}
      </div>

      <QuickBuyToast />
    </>
  );
}

/** Polls trending feed while the Trending tab is open. */
function Feed({ frame, onList }: { frame: Frame; onList: (trending: { frame: Frame; list: Market[] }) => void }) {
  const list = useTrending(frame);
  useEffect(() => {
    if (list) onList({ frame, list });
  }, [list, frame, onList]);
  return null;
}

function Choice({
  on,
  subtle = false,
  onClick,
  children,
}: {
  on: boolean;
  subtle?: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={on}
      className={`flex h-9 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-[8px] px-2.5 text-[14px] font-semibold transition-colors xl:px-3 ${
        on
          ? subtle
            ? "bg-white/[0.17] text-white"
            : "bg-blood text-white"
          : "text-white/70 hover:bg-white/[0.08] hover:text-white"
      }`}
    >
      {children}
    </button>
  );
}

/** Column heading: click sorts ascending/descending; Quick buy column is non-sortable. */
function Head({
  column: { id, name, hint, hides = "", left },
  order,
  onSort,
  className = "",
}: {
  column: Column;
  order: { sort: Sort; up: boolean } | null;
  onSort: (sort: Sort) => void;
  className?: string;
}) {
  if (id === "buy") {
    return (
      <span
        role="columnheader"
        title={hint}
        className={`${hides} flex min-w-0 items-center justify-end whitespace-nowrap pr-2.5 text-white/55`}
      >
        {name}
      </span>
    );
  }
  const on = order?.sort === id;
  const Arrow = order?.up ? CaretUp : CaretDown;
  return (
    <span role="columnheader" aria-sort={on ? (order.up ? "ascending" : "descending") : undefined} className={`${hides} ${className} min-w-0`}>
      <button
        type="button"
        onClick={() => onSort(id)}
        title={hint}
        className={`flex size-full items-center gap-1 whitespace-nowrap transition-colors focus-visible:-outline-offset-2 ${
          left ? "justify-start pl-2.5" : id === "age" ? "justify-end pr-3.5" : "justify-end pr-2.5"
        } ${on ? "font-semibold text-white" : "hover:text-white"}`}
      >
        <span className="relative">
          {name}
          {on && <Arrow size={11} weight="fill" className="absolute left-full top-1/2 ml-0.5 -translate-y-1/2 text-accent" />}
        </span>
      </button>
    </span>
  );
}

/** Static shell before URL search params hydrate. */
export function Before() {
  return (
    <>
      <div className="flex h-[84px] items-center rounded-[16px] bg-black pl-[106px] max-lg:h-[76px]">
        <h1 className="font-display text-[30px] leading-none">Screener</h1>
      </div>
      <div className={`${TICKER} max-lg:mt-[124.6px] max-sm:mt-[120.6px]`} />
      <div className="card mt-[68px] overflow-clip rounded-[14px] max-lg:mt-[122px]">
        <div className="h-[60px] bg-[#141415] max-md:hidden" />
        <Waiting />
      </div>
    </>
  );
}

/** Loading skeleton rows matching desktop `60px` and mobile `80px` heights. */
function Waiting() {
  return (
    <div aria-hidden>
      {Array.from({ length: 14 }, (_, i) => (
        <div
          key={i}
          className="flex h-[60px] items-center gap-3 border-t border-white/[0.07] pl-[32px] max-md:h-[80px] max-md:pl-3"
          style={{ opacity: 1 - i * 0.06 }}
        >
          <span className="size-10 rounded-[10px] bg-well" />
          <span className="grid gap-1.5">
            <span className="h-3 w-20 bg-well" />
            <span className="h-2.5 w-32 bg-well" />
          </span>
        </div>
      ))}
    </div>
  );
}
