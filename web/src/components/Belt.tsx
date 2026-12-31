"use client";

import { useLayoutEffect, useRef } from "react";

/** A list that takes new rows on top and moves down in one piece, so that no two rows can meet on the way. Give it one
 *  row more than `className` or `high`, in pixels, leaves room for: that one slides out below.
 *  Where rows come faster than that, `lasts` says how many milliseconds one of them takes, so that it stands before the next one comes.
 *  With an `order` it has no top: rows that change places then slide to the new one, as long as the order is the same. */
export function Belt({ top, high, lasts = 500, order, role, className = "", children }: { top?: string | number; high?: number; lasts?: number; order?: unknown; role?: string; className?: string; children: React.ReactNode }) {
  const list = useRef<HTMLUListElement>(null);
  const last = useRef<{ top: typeof top; row: HTMLElement | null }>({ top: undefined, row: null });

  useLayoutEffect(() => {
    const before = last.current;
    const row = (list.current?.firstElementChild ?? null) as HTMLElement | null;
    last.current = { top, row };
    if (!list.current || !row || before.top === undefined || top === undefined || before.top === top) return;
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    // As far as the row that was on top went down.
    const step = before.row?.isConnected ? before.row.offsetTop - row.offsetTop : row.offsetHeight;
    // Another list altogether is simply there.
    if (Math.abs(step) > row.offsetHeight * 10) return;
    list.current.animate([{ transform: `translateY(${-step}px)` }, { transform: "none" }], { duration: lasts, easing: "cubic-bezier(0.3, 0, 0.2, 1)" });
  }, [top]);

  // The rows themselves stay the same elements, so where each of them stood last time is all there is to know.
  const stood = useRef<{ order: unknown; places: Map<Element, number> }>({ order: undefined, places: new Map() });
  useLayoutEffect(() => {
    if (order === undefined || !list.current) return;
    const { order: before, places } = stood.current;
    const rows = [...list.current.children] as HTMLElement[];
    stood.current = { order, places: new Map(rows.map((row, i) => [row, i])) };
    if (before !== order || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const [tall, above] = [rows[0]?.offsetHeight ?? 0, -list.current.getBoundingClientRect().top];
    rows.forEach((row, i) => {
      const was = places.get(row);
      // Only what somebody sees, and nothing flies across the whole page.
      if (was === undefined || was === i || (i + 1) * tall < above || i * tall > above + innerHeight) return;
      row.animate([{ transform: `translateY(${Math.min(Math.max(was - i, -12), 12) * tall}px)` }, { transform: "none" }], { duration: 420, easing: "cubic-bezier(0.3, 0, 0.2, 1)" });
    });
  });

  return (
    <div className={`overflow-hidden ${className}`} style={{ height: high }}>
      <ul ref={list} role={role}>{children}</ul>
    </div>
  );
}
