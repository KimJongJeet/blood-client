"use client";

import { CaretDown, List, MagnifyingGlass, X } from "@phosphor-icons/react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { type Chapter, CHAPTERS, groups, hrefOf, search } from "@/lib/docs/chapters";

const GROUPS = groups();

/** Every chapter under its group, and a field that finds chapters and headings. On a phone it folds up into a button. */
export function Sidebar() {
  const here = usePathname();
  const router = useRouter();
  const [asked, setAsked] = useState("");
  const [open, setOpen] = useState(false);
  const field = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const box = useRef<HTMLElement>(null);
  const chapter: Chapter = CHAPTERS.find((one) => hrefOf(one.slug) === here) ?? CHAPTERS[0];
  const hits = search(asked);

  const leave = () => {
    setAsked("");
    setOpen(false);
  };
  useEffect(leave, [here]);
  // In a low window the list is longer than the screen: bring the chapter one is in to its middle.
  useEffect(() => {
    const link = box.current?.querySelector('[aria-current="page"]')?.getBoundingClientRect();
    const frame = box.current?.getBoundingClientRect();
    if (link && frame && (link.top < frame.top || link.bottom > frame.bottom)) box.current!.scrollTop += link.top - frame.top - frame.height / 2;
  }, [here]);
  useEffect(() => {
    const slash = (event: KeyboardEvent) => {
      if (event.key !== "/" || event.ctrlKey || event.metaKey || event.altKey) return;
      if (event.target instanceof HTMLElement && event.target.closest("input, textarea, select, [contenteditable]")) return;
      event.preventDefault();
      flushSync(() => setOpen(true));
      field.current?.focus();
    };
    addEventListener("keydown", slash);
    return () => removeEventListener("keydown", slash);
  }, []);

  /** Up and down go through what was found, from the field and back to it. */
  const move = (event: React.KeyboardEvent) => {
    if (event.key === "Escape") return asked ? setAsked("") : leave();
    if (event.key === "Enter" && event.target === field.current && hits[0]) {
      router.push(hits[0].href);
      return leave();
    }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const links = [...(list.current?.querySelectorAll("a") ?? [])];
    if (!links.length) return;
    event.preventDefault();
    const next = links.indexOf(document.activeElement as HTMLAnchorElement) + (event.key === "ArrowDown" ? 1 : -1);
    if (next < 0) field.current?.focus();
    else links[Math.min(next, links.length - 1)].focus();
  };

  return (
    <aside ref={box} className="lg:sticky lg:top-[77px] lg:max-h-[calc(100dvh-77px)] lg:self-start lg:overflow-y-auto lg:pb-4 lg:pl-3.5 lg:pt-10 lg:-ml-3.5 lg:[scrollbar-color:rgb(255_255_255/0.25)_transparent] lg:[scrollbar-width:thin]" onKeyDown={move}>
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="card flex h-[58px] w-full items-center gap-3 px-4 text-left lg:hidden">
        {open ? <X size={24} weight="bold" /> : <List size={24} weight="bold" />}
        <span className="min-w-0 flex-1 truncate text-[18px]">
          <span className="text-white/60">Docs, </span>
          <span className="font-semibold">{chapter.name}</span>
        </span>
        <CaretDown size={20} weight="bold" className={`transition-transform duration-200 ${open ? "rotate-180" : ""}`} />
      </button>

      <div className={`max-lg:mt-3 ${open ? "" : "max-lg:hidden"}`}>
        <label className="relative block">
          <span className="sr-only">Search the docs</span>
          <MagnifyingGlass size={20} weight="bold" className="pointer-events-none absolute left-4 top-1/2 -translate-y-1/2 text-white/60" />
          <input
            ref={field}
            type="search"
            value={asked}
            onChange={(event) => setAsked(event.target.value)}
            placeholder="Search the docs"
            autoComplete="off"
            spellCheck={false}
            className="h-[50px] w-full rounded-[12px] border border-white/20 bg-[#0d0d0e] pl-11 pr-3 text-[17px] placeholder:text-white/50 [&::-webkit-search-cancel-button]:hidden"
          />
        </label>

        {asked.trim() ? (
          <div className="mt-4">
            <p aria-live="polite" className="text-[16px] text-white/60">{hits.length ? `${hits.length} found` : "Nothing by that name"}</p>
            <ul ref={list} className="mt-2 grid gap-1">
              {hits.map((hit) => (
                <li key={hit.href}>
                  <Link href={hit.href} onClick={leave} className="block rounded-[11px] px-3 py-2.5 transition-colors hover:bg-white/[0.07] focus-visible:bg-white/[0.07]">
                    <span className="block text-[17px] font-semibold leading-snug">{hit.title}</span>
                    <span className="block text-[15px] text-white/60">{hit.under}</span>
                  </Link>
                </li>
              ))}
            </ul>
          </div>
        ) : (
          <nav aria-label="Docs" className="mt-6 grid gap-6 max-lg:grid-cols-2 max-lg:gap-x-4 lg:gap-[18px]">
            {GROUPS.map(([name, chapters]) => (
              <div key={name}>
                <p className="text-[16px] text-white/55">{name}</p>
                <ul className="mt-1.5 lg:mt-1">
                  {chapters.map((one) => {
                    const active = hrefOf(one.slug) === here;
                    return (
                      <li key={one.slug}>
                        <Link href={hrefOf(one.slug)} aria-current={active ? "page" : undefined} className={`relative flex min-h-11 items-center py-1.5 text-[17px] leading-snug transition-colors lg:min-h-[33px] lg:py-0.5 ${active ? "font-semibold text-white" : "text-white/70 hover:text-white"}`}>
                          {active && <span className="absolute inset-y-1 -left-3.5 w-[4px] rounded-full bg-blood max-lg:hidden" />}
                          <span className={active ? "max-lg:text-accent" : ""}>{one.name}</span>
                        </Link>
                      </li>
                    );
                  })}
                </ul>
              </div>
            ))}
          </nav>
        )}
      </div>
    </aside>
  );
}
