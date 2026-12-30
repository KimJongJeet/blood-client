"use client";

import { type RefObject, useEffect, useRef } from "react";
import type { Field } from "@/lib/pixels";
import { usePixels } from "@/lib/use-pixels";
import { ground, paint, type Tab } from "@/lib/vein";

/** CSS pixels to a pixel. */
const SIZE = 2;

/** The ground of the menu bar and the blood in it. Whatever has `data-tab` in the bar gets blood behind it: all of it for
 *  "on", a third for "warm", and all of it as long as the pointer or the keyboard is there. */
export function Vein({ bar }: { bar: RefObject<HTMLElement | null> }) {
  const tabs = useRef(new Map<Element, Tab>());
  const still = useRef<Field | null>(null);
  const last = useRef(0);

  useEffect(() => {
    const element = bar.current;
    if (!element) return;
    const measure = () => {
      const { left } = element.getBoundingClientRect();
      const known = tabs.current;
      tabs.current = new Map([...element.querySelectorAll("[data-tab]")].flatMap((entry) => {
        const at = entry.getBoundingClientRect();
        if (!at.width) return [];
        const [from, to] = [Math.round((at.left - left) / SIZE), Math.round((at.right - left) / SIZE)];
        return [[entry, { want: 0, level: 0, ...known.get(entry), from, to }]];
      }));
    };
    const watch = new ResizeObserver(measure);
    watch.observe(element);
    for (const entry of element.querySelectorAll("[data-tab]")) watch.observe(entry);
    return () => watch.disconnect();
  }, [bar]);

  const canvas = usePixels(SIZE, 20, (field, now) => {
    if (still.current?.width !== field.width || still.current.height !== field.height) still.current = ground(field.width, field.height);
    for (const [entry, tab] of tabs.current) {
      const says = entry.getAttribute("data-tab");
      tab.want = says === "on" || (says !== "shut" && entry.matches(":hover, :focus-visible")) ? 1 : says === "warm" ? 0.3 : 0;
    }
    paint(field, now, Math.min(Math.max(now - last.current, 0), 0.2), [...tabs.current.values()], still.current);
    last.current = now;
  });

  return (
    <div aria-hidden className="pointer-events-none absolute inset-0 -z-10 overflow-hidden">
      <canvas ref={canvas} className="absolute left-0 top-0 [image-rendering:pixelated]" />
    </div>
  );
}
