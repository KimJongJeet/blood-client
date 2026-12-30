"use client";

import { ArrowDown, ArrowUp, CaretDown } from "@phosphor-icons/react";
import { memo, type RefObject, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { usePicture } from "@/lib/forensics/use";
import { useHolderList } from "@/lib/holders";
import { FIRST_VIEW, fromMap, priceOf, type Row, type View, type Whom } from "@/lib/holders-read";
import { inSight } from "@/lib/in-sight";
import type { Market } from "@/lib/market";
import { useInSight } from "@/lib/use-in-sight";
import { type Column, columnsFor, type Facts, GAP, PLACE, templateOf } from "./holders/columns";
import { Head } from "./holders/Head";
import { Opened } from "./holders/Opened";
import { Sieve } from "./holders/Sieve";
import { many, useNow } from "./parts";

const BLANK = Array.from({ length: 12 }, (_, i) => i);
/** What the map knows of a holder before the list has come. */
const MAPPED = new Set(["place", "wallet", "share", "worth"]);
/** What stands there if nobody is in the list. */
const EMPTY: Record<Whom, string> = { holders: "Nobody holds it right now.", traders: "Our books have no trades of it.", early: "Our books do not go back to its first trades." };
const ROW = "grid h-[36px] items-center px-3 text-[13px] leading-[16px] tabular-nums";

type Shared = { mint: string; market: Market | null; onPick: (wallet: string) => void; onMap?: (wallet: string) => void };

/** Who holds the coin: how many, how much of it, and what is known of each of them. */
export const Holders = (props: Shared & { seek?: { wallet: string } | null }) => <Wallets who="holders" {...props} />;

/** The holders of a coin, those who made the most with it, or those who came first. */
export function Wallets({ who, mint, market, onPick, onMap, seek }: Shared & { who: Whom; seek?: { wallet: string } | null }) {
  const [view, setView] = useState<View>(FIRST_VIEW[who]);
  const [open, setOpen] = useState<string | null>(null);
  const asked = useDeferredValue(view);
  const [box, width] = useWidth();
  const { pages: fresh, more, busy, lost } = useHolderList(mint, asked, useInSight(box));
  // What was there stays until the other list has come.
  const [last, setLast] = useState({ mint, pages: fresh });
  if (fresh && fresh !== last.pages) setLast({ mint, pages: fresh });
  const pages = fresh ?? (last.mint === mint ? last.pages : null);
  const now = useNow();

  const page = pages?.[0] ?? null;
  const { picture } = usePicture(mint, 30_000);
  const early = useMemo(() => {
    const rows = page || !picture || view !== FIRST_VIEW.holders ? [] : fromMap(picture);
    return rows.length ? rows : null;
  }, [page, picture, view]);
  /** The rows still are what somebody asked for before. */
  const old = !lost && (!fresh || view !== asked);
  /** Nobody has found an owner, and nobody can say that there is none. */
  const uncounted = page !== null && who === "holders" && !page.total && page.count === null && !view.only && !view.find;
  const known = page?.rows ?? (lost ? early : null);
  const columns = useMemo(() => columnsFor(who, width - 24, known), [who, width, known]);
  const template = templateOf(columns);
  const supply = page?.supply ?? (early ? picture!.supply : 1);
  const most = Math.max(...(page?.rows ?? early ?? []).map(({ coins }) => (coins / supply) * 100), 0.0001);
  const change = useCallback((some: Partial<View>) => {
    setView((had) => ({ ...had, ...some }));
    setOpen(null);
    box.current?.scrollTo({ top: 0 });
  }, [box]);
  const toggle = useCallback((address: string) => setOpen((had) => (had === address ? null : address)), []);
  /** Shows a wallet that may stand anywhere in the list. */
  const onRow = useCallback((wallet: string) => {
    setView({ ...FIRST_VIEW[who], find: wallet });
    setOpen(wallet);
    box.current?.scrollTo({ top: 0 });
  }, [box, who]);
  const [sought, setSought] = useState<typeof seek>(null);
  if (seek && seek !== sought) {
    setSought(seek);
    setView({ ...FIRST_VIEW[who], find: seek.wallet });
    setOpen(seek.wallet);
  }
  const facts: Facts = { price: priceOf(market), supply, most, now: Math.floor(now / 15_000) * 15_000, since: page && !page.whole ? page.since : null };
  const all = { mint, columns, template, facts, open, onPick, onMap, onRow, made: market?.made ?? null, onOpen: toggle };

  return (
    <div ref={box} data-holders className="@container relative min-h-0 flex-1 basis-0 overflow-y-auto [scrollbar-width:thin]">
      {who === "holders" && <Head page={page} market={market} lost={lost} />}
      <div className="sticky top-0 z-10">
        <Sieve page={page} view={view} onView={change} />
        <div className="grid h-[24px] items-center border-b border-white/10 bg-[#161618] px-3 text-[13px] font-medium text-white/60" style={{ gridTemplateColumns: template, columnGap: GAP }}>
          {columns.map((column) => <Name key={column.id} column={column} view={view} onView={change} />)}
        </div>
      </div>
      <div aria-busy={old} className={`transition-opacity duration-200 ${pages && old ? "opacity-45" : ""}`}>
        {pages
          ? pages.map(({ rows }, i) => <Hundred key={i} rows={rows} {...all} />)
          : early
            ? <Hundred rows={early} waits={!lost} {...all} />
            : !lost &&
              BLANK.map((i) => (
                <div key={i} className={`${ROW} border-b border-white/[0.06] text-white/25`} style={{ gridTemplateColumns: template, columnGap: GAP }}>
                  {columns.map(({ id, left }) => (id === PLACE.id ? <span key={id}>{i + 1}</span> : <Bar key={id} left={left} />))}
                </div>
              ))}
      </div>
      {((lost && !pages) || uncounted) && <p role="status" className="px-6 py-10 text-center text-[14px] text-white/60">This cannot be read right now.</p>}
      {page && !page.total && !uncounted && <p className="px-6 py-10 text-center text-[14px] text-white/60">{view.find ? "None of them fits this." : view.only ? "None of them holds it any more." : EMPTY[who]}</p>}
      {pages && <End more={more} busy={busy} says={page && who === "holders" && page.total > 0 && !view.only && !view.find && view.sort !== "share" && page.count !== null && page.count > page.among ? `The ${many(page.among)} largest of ${many(page.count)}` : null} />}
    </div>
  );
}

/** How wide the element is, from the moment on that it stands. */
function useWidth() {
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(900);
  useEffect(() => {
    if (!box.current) return;
    const watch = new ResizeObserver(([{ contentRect }]) => setWidth(Math.round(contentRect.width)));
    watch.observe(box.current);
    return () => watch.disconnect();
  }, []);
  return [box, width] as const;
}

/** Says whether the element is in the part of the list that can be seen, or so near to it, and says it again as soon as that changes. */
function useNear(place: RefObject<HTMLElement | null>, margin: number, onNear: ((near: boolean) => void) | null) {
  useEffect(() => {
    if (!place.current || !onNear) return;
    const watch = new IntersectionObserver((seen) => onNear(inSight(seen)), { root: place.current.closest("[data-holders]"), rootMargin: `${margin}px` });
    watch.observe(place.current);
    return () => watch.disconnect();
  }, [place, margin, onNear]);
}

/** The name of a column. A click puts the list in its order, and another one turns that round. */
function Name({ column: { name, says, head, sort, left }, view, onView }: { column: Column; view: View; onView: (change: Partial<View>) => void }) {
  if (!sort) return <span className={left ? "" : "text-right"}>{head ?? name}</span>;
  const on = view.sort === sort;
  const Arrow = view.up ? ArrowUp : ArrowDown;
  return (
    <button
      type="button"
      title={says}
      aria-label={`Sort by ${name}`}
      aria-pressed={on}
      onClick={() => onView({ sort, up: on ? !view.up : false })}
      className={`inline-flex h-full min-w-0 items-center justify-end gap-1 whitespace-nowrap transition-colors hover:text-white focus-visible:-outline-offset-2 ${on ? "text-white" : ""}`}
    >
      {on && <Arrow size={11} weight="bold" aria-hidden className="shrink-0 text-accent" />}
      {head ?? name}
    </button>
  );
}

/** Something that is still on its way. */
const Bar = ({ left }: { left?: true }) => <span className={`block h-[12px] w-3/5 max-w-[88px] animate-pulse bg-white/[0.07] motion-reduce:animate-none ${left ? "" : "ml-auto"}`} />;

type Doings = { mint: string; made: number | null; onOpen: (address: string) => void; onPick: (wallet: string) => void; onMap?: (wallet: string) => void; onRow: (wallet: string) => void };
type Lines = Doings & { rows: Row[]; columns: Column[]; template: string; facts: Facts; open: string | null; waits?: boolean };

/** A page of rows. The price moves on in those that can be seen, and the others wait until they are. */
function Hundred(props: Lines) {
  const place = useRef<HTMLOListElement>(null);
  const [near, setNear] = useState(true);
  const [facts, setFacts] = useState(props.facts);
  if (near && facts !== props.facts && Object.entries(props.facts).some(([name, value]) => facts[name as keyof Facts] !== value)) setFacts(props.facts);
  useNear(place, 300, setNear);
  return (
    <ol ref={place}>
      <Rows {...props} facts={facts} />
    </ol>
  );
}

const Rows = memo(function Rows({ rows, open, ...rest }: Lines) {
  return rows.map((row) => <Line key={row.address} row={row} isOpen={open === row.address} {...rest} />);
});

const Line = memo(function Line({ row, columns, template, facts, isOpen, waits, onOpen, ...rest }: Doings & { row: Row; columns: Column[]; template: string; facts: Facts; isOpen: boolean; waits?: boolean }) {
  return (
    <li className={`border-b border-white/[0.06] ${isOpen ? "bg-white/[0.035]" : "[contain-intrinsic-size:auto_37px] [content-visibility:auto]"}`}>
      <button type="button" aria-expanded={isOpen} onClick={() => onOpen(row.address)} className={`${ROW} w-full text-left transition-colors hover:bg-white/[0.05] focus-visible:-outline-offset-2`} style={{ gridTemplateColumns: template, columnGap: GAP }}>
        {columns.map(({ id, left, cell }) => <span key={id} className={`min-w-0 ${left ? "" : "text-right"}`}>{waits && !MAPPED.has(id) ? <Bar left={left} /> : cell(row, facts)}</span>)}
        <CaretDown size={12} weight="bold" aria-hidden className={`justify-self-end text-white/40 transition-transform duration-200 ${isOpen ? "rotate-180" : ""}`} />
      </button>
      {isOpen && <Opened row={row} facts={facts} shown={columns.map(({ id }) => id)} {...rest} />}
    </li>
  );
});

/** The end of what has been read. Whoever comes near it gets more, and whoever is still there when that has come gets more again. */
function End({ more, busy, says }: { more: (() => void) | null; busy: boolean; says: string | null }) {
  const here = useRef<HTMLDivElement>(null);
  useNear(here, 600, useMemo(() => (more && !busy ? (near) => void (near && more()) : null), [more, busy]));
  return (
    <div ref={here} className={`grid place-items-center text-[13px] text-white/45 ${more || says ? "h-[46px]" : ""}`}>
      {more ? busy && <span className="size-4 animate-spin rounded-full border-2 border-white/15 border-t-blood" /> : says}
    </div>
  );
}
