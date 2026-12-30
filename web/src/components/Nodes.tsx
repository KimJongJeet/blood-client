"use client";

import { ArrowRight, MagnifyingGlass } from "@phosphor-icons/react";
import Link from "next/link";
import { useEffect, useMemo, useRef, useState } from "react";
import { elsewhere } from "@/lib/block";
import { DROP } from "@/lib/art";
import { capColour, clientName } from "@/lib/clients";
import { useFeed } from "@/lib/feed";
import type { NodeRow } from "@/lib/feed-types";
import { count, short } from "@/lib/format";
import { Belt } from "./Belt";
import { Button } from "./Button";
import { Forest } from "./nodes/Forest";
import { Pixels } from "./Pixels";

const COLUMNS = "grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-5 px-5 sm:px-7 lg:grid-cols-[1.6fr_1.7fr_0.8fr_1.1fr_0.8fr]";
/** The slowest round trip the lane has room for. */
const FAR = 400;

const ORDERS = [["fresh", "Just answered"], ["near", "Closest"], ["far", "Farthest"]] as const;
type Order = (typeof ORDERS)[number][0];

/** The table of nodes: five on the front page, `full` on its own under a picture of all of them. */
export function Nodes({ full = false }: { full?: boolean }) {
  const { live, nodes } = useFeed();
  const [order, setOrder] = useState<Order>("fresh");
  const [query, setQuery] = useState("");
  const [room, setRoom] = useState(full ? 10 : 5);
  const field = useRef<HTMLInputElement>(null);
  const fresh = useRef<{ at: number; ids: number[] }>({ at: 0, ids: [] });

  useEffect(() => {
    if (location.hash === "#find") field.current?.focus();
  }, []);

  const known = useMemo(() => new Map(nodes.map((row) => [row[0], row])), [nodes]);
  // One more row a second: enough to see that it lives, slow enough to read.
  if (live && nodes.length && live.at !== fresh.current.at) {
    const { ids } = fresh.current;
    const heard = live.beats.map(([id]) => id).filter((id) => known.has(id) && !ids.includes(id));
    const wanted = Math.max(room + 1 - ids.length, 1);
    const start = ids.length <= room ? nodes.filter((row) => row[4] && !heard.includes(row[0]) && !ids.includes(row[0])).slice(0, wanted).map((row) => row[0]) : [];
    fresh.current = { at: live.at, ids: [...heard.slice(0, wanted), ...ids, ...start].slice(0, room + 1) };
  }

  const wanted = query.trim().toLowerCase();
  const found = useMemo(() => {
    if (wanted.length >= 2) return nodes.filter(([, name, client, version]) => name.toLowerCase().startsWith(wanted) || clientName(client).toLowerCase().startsWith(wanted) || version.startsWith(wanted));
    if (order === "fresh") return null;
    const sign = order === "near" ? 1 : -1;
    return nodes.filter((row) => row[4] > 0).sort((a, b) => sign * (a[4] - b[4]));
  }, [nodes, wanted, order]);
  const rows = found ? found.slice(0, room) : fresh.current.ids.map((id) => known.get(id)).filter((row) => row !== undefined);

  return (
    <section className={full ? "" : "mt-14"}>
      {full && <Forest query={query} onQuery={setQuery} found={wanted.length >= 2 ? found : null} field={field} />}
      <div className={`flex flex-wrap items-center gap-x-6 gap-y-4 ${full ? "mt-7" : ""}`}>
        {!full && <h2 className="font-display text-[34px] leading-[1.13]">Nodes</h2>}
        <div className="flex gap-0.5 rounded-[11px] bg-white/[0.08] p-1">
          {ORDERS.map(([id, name]) => (
            <button key={id} type="button" onClick={() => { setOrder(id); setQuery(""); }} aria-pressed={order === id && !wanted} className={`h-9 rounded-[8px] px-3.5 text-[15px] font-semibold transition-colors ${order === id && !wanted ? "bg-blood text-white" : "text-white/70 hover:text-white"}`}>
              {name}
            </button>
          ))}
        </div>
        {!full && (
          <Link href="/nodes" className="group flex items-center gap-2 text-[17px] font-semibold text-accent transition-colors hover:text-white">
            All nodes <ArrowRight size={18} weight="bold" className="transition-transform group-hover:translate-x-1" />
          </Link>
        )}
        {!full && <form
          onSubmit={(event) => {
            event.preventDefault();
            field.current?.focus();
          }}
          className="ml-auto flex h-14 w-full items-center gap-3 rounded-[14px] border border-white/15 bg-panel pl-4 pr-1.5 transition-colors focus-within:border-white/50 lg:w-[474px]"
        >
          <MagnifyingGlass size={22} className="shrink-0 text-white/60" />
          <input ref={field} id="find" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Identity, client or release" aria-label="Find a node by identity, client or release" spellCheck={false} autoComplete="off" className="h-full min-w-0 flex-1 bg-transparent text-[17px] outline-none placeholder:text-white/50" />
          <Button onClick={() => field.current?.focus()} look="quiet" className="h-11">Find</Button>
        </form>}
      </div>

      <div className="card mt-5 overflow-hidden rounded-[16px]">
        <div className={`${COLUMNS} h-11 bg-white/[0.045] text-[15px] text-white/65`}>
          <span>Node</span>
          <span className="max-lg:hidden">Distance</span>
          <span className="max-lg:text-right">Round trip</span>
          <span className="max-lg:hidden">Client</span>
          <span className="max-lg:hidden">Release</span>
        </div>
        <Belt top={found ? undefined : rows[0]?.[0]} className={wanted ? "" : found ? "min-h-[395px]" : full ? "h-[790px]" : "h-[395px]"}>
          {rows.map((row) => <Row key={row[0]} row={row} />)}
          {wanted && nodes.length > 0 && !rows.length && <li className="px-7 py-10 text-center text-[17px] text-white/65">No node starts with “{query.trim()}”. Try the first letters of its identity.</li>}
        </Belt>
      </div>
      {found && (
        <div className="mt-4 flex flex-wrap items-center justify-between gap-4 text-[16px] text-white/60">
          <p className="tabular-nums">{count(Math.min(rows.length, found.length))} of {count(found.length)} nodes</p>
          {full && found.length > rows.length && <Button look="quiet" onClick={() => setRoom(room + 40)}>Show more</Button>}
        </div>
      )}
    </section>
  );
}

function Row({ row: [, name, client, version, rtt] }: { row: NodeRow }) {
  const along = Math.log(Math.max(rtt, 0.3) / 0.3) / Math.log(FAR / 0.3);
  return (
    <li className="h-[79px] border-t border-white/10">
      <a href={elsewhere("address", name)} target="_blank" rel="noreferrer" className={`${COLUMNS} h-full text-[17px] tabular-nums transition-colors hover:bg-blood/12`}>
        <span className="flex min-w-0 items-center gap-4">
          <Pixels art={DROP} className="h-[34px] w-[26px] shrink-0" />
          <span className="min-w-0">
            <span className="block truncate text-[18px] font-semibold">{short(name)}</span>
            <span className="mt-0.5 flex items-center gap-2 text-[15px] text-white/60 lg:hidden">
              <span className="size-2.5" style={{ background: capColour(client) }} /> {clientName(client)} {version}
            </span>
          </span>
        </span>
        <span className="relative mr-10 h-1 bg-white/10 max-lg:hidden" aria-hidden>
          {rtt > 0 && (
            <>
              <span className="absolute inset-y-0 left-0 bg-blood" style={{ width: `${Math.min(along, 1) * 100}%` }} />
              <span className="absolute top-1/2 size-3 -translate-x-1/2 -translate-y-1/2 bg-[#ff8470]" style={{ left: `${Math.min(along, 1) * 100}%` }} />
            </>
          )}
        </span>
        <span className="font-semibold max-lg:text-right">{rtt ? `${rtt} ms` : "No answer"}</span>
        <span className="flex items-center gap-2.5 max-lg:hidden">
          <span className="size-3" style={{ background: capColour(client) }} /> {clientName(client)}
        </span>
        <span className="text-white/75 max-lg:hidden">{version}</span>
      </a>
    </li>
  );
}
