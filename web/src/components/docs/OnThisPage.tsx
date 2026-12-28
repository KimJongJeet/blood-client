"use client";

import { useEffect, useState } from "react";

/** The headings of a chapter, with a vein beside them that is full down to where the reader is. */
export function OnThisPage({ parts }: { parts: readonly (readonly [id: string, title: string])[] }) {
  const [here, setHere] = useState(0);

  useEffect(() => {
    let frame = 0;
    const look = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const tops = parts.map(([id]) => document.getElementById(id)?.getBoundingClientRect().top ?? Infinity);
        const atEnd = innerHeight + scrollY >= document.documentElement.scrollHeight - 4;
        const passed = tops.filter((top) => top < 180).length;
        setHere(atEnd ? parts.length - 1 : Math.max(0, passed - 1));
      });
    };
    look();
    addEventListener("scroll", look, { passive: true });
    addEventListener("resize", look);
    return () => {
      cancelAnimationFrame(frame);
      removeEventListener("scroll", look);
      removeEventListener("resize", look);
    };
  }, [parts]);

  return (
    <nav aria-label="On this page" className="sticky top-[108px] self-start max-xl:hidden">
      <p className="text-[16px] font-semibold">On this page</p>
      <ul className="mt-3">
        {parts.map(([id, title], i) => (
          <li key={id} className={`border-l-[3px] transition-colors duration-300 ${i <= here ? "border-blood" : "border-white/15"}`}>
            <a href={`#${id}`} aria-current={i === here ? "location" : undefined} className={`block py-[7px] pl-4 text-[16px] leading-snug transition-colors ${i === here ? "text-white" : "text-white/60 hover:text-white"}`}>
              {title}
            </a>
          </li>
        ))}
      </ul>
    </nav>
  );
}
