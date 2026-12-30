import Link from "next/link";
import type { ReactNode } from "react";
import { count } from "@/lib/format";
import { Belt } from "./Belt";

const HIGH = 56;

/** The real rows behind a picture, for who does not believe it. `heads` are the names of the columns and how each one looks,
 *  and the list has room for `rows` rows from the start, so that nothing below it moves. */
export function Proof({ title, heads, columns, rows, lines }: { title: string; heads: [name: string, look?: string][]; columns: string; rows: number; lines: { key: string; cells: ReactNode[] }[] }) {
  const grid = `grid items-center gap-x-3 ${columns}`;
  return (
    <section className="card p-5 sm:p-8">
      <h2 className="font-display text-[28px] leading-[1.13]">{title}</h2>
      <div className={`${grid} mt-5 h-10 border-b border-white/10 text-[16px] text-white/60`}>
        {heads.map(([name, look]) => <span key={name} className={look}>{name}</span>)}
      </div>
      <Belt top={lines[0]?.key} high={rows * HIGH}>
        {lines.map(({ key, cells }) => (
          <li key={key} className={`${grid} border-b border-white/10 text-[17px] tabular-nums`} style={{ height: HIGH }}>
            {cells.map((cell, i) => <span key={heads[i][0]} className={`min-w-0 truncate ${heads[i][1] ?? ""}`}>{cell}</span>)}
          </li>
        ))}
      </Belt>
    </section>
  );
}

/** A block by its number, that leads to everything about it. */
export function BlockLink({ slot }: { slot: number }) {
  return <Link href={`/explorer/block/${slot}`} prefetch={false} className="font-semibold transition-colors hover:text-accent">{count(slot)}</Link>;
}

/** What is known about one thing, name by name. */
export function Facts({ title, items }: { title: string; items: [name: string, value: ReactNode][] }) {
  return (
    <section className="card p-5 sm:p-8">
      <h2 className="font-display text-[28px] leading-[1.13]">{title}</h2>
      <dl className="mt-5 border-t border-white/10">
        {items.map(([name, value]) => (
          <div key={name} className="flex min-h-14 items-center justify-between gap-5 border-b border-white/10 text-[17px] tabular-nums">
            <dt className="shrink-0 text-white/60">{name}</dt>
            <dd className="min-w-0 truncate font-semibold">{value ?? "…"}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}
