"use client";

import { MagnifyingGlass, X } from "@phosphor-icons/react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { findMethods, METHODS } from "@/lib/methods";

/** The way to a method by its name. What fits is told with every letter, so that its drops light up. */
export function FindMethod({ onFound, onPick, className = "" }: { onFound: (found: number[] | null, at: number) => void; onPick: (i: number) => void; className?: string }) {
  const list = useId();
  const around = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const rows = useRef<HTMLUListElement>(null);
  const [text, setText] = useState("");
  const [open, setOpen] = useState(false);
  const [at, setAt] = useState(0);
  const found = useMemo(() => findMethods(text), [text]);
  const typed = text.trim() !== "";
  const shown = open && typed;

  const mark = (next: number, among = found, any = typed) => {
    setAt(next);
    onFound(any ? among : null, among[next] ?? -1);
  };
  const type = (next: string) => {
    setText(next);
    setOpen(true);
    mark(0, findMethods(next), next.trim() !== "");
  };
  const pick = (i: number | undefined) => {
    if (i === undefined) return;
    type("");
    setOpen(false);
    field.current?.blur();
    onPick(i);
  };
  const key = (event: React.KeyboardEvent) => {
    if ((event.key === "ArrowDown" || event.key === "ArrowUp") && found.length) {
      event.preventDefault();
      setOpen(true);
      const next = (at + (event.key === "ArrowDown" ? 1 : found.length - 1)) % found.length;
      mark(next);
      rows.current?.children[next]?.scrollIntoView({ block: "nearest" });
    } else if (event.key === "Escape") type("");
  };

  useEffect(() => {
    const away = (event: PointerEvent) => around.current?.contains(event.target as Node) || setOpen(false);
    addEventListener("pointerdown", away);
    return () => removeEventListener("pointerdown", away);
  }, []);

  return (
    <div ref={around} className={`relative ${className}`}>
      <form role="search" onSubmit={(event) => { event.preventDefault(); pick(found[at]); }} className="flex h-[58px] items-center gap-3 rounded-[14px] border border-white/20 bg-black/75 pl-4 pr-1.5 transition-colors focus-within:border-white/45">
        <MagnifyingGlass size={22} weight="bold" aria-hidden className="shrink-0 text-white/60" />
        <input
          ref={field}
          role="combobox"
          aria-expanded={shown}
          aria-controls={list}
          aria-activedescendant={shown && found.length ? `${list}-${at}` : undefined}
          aria-label="Find a method"
          value={text}
          onChange={(event) => type(event.target.value)}
          onFocus={() => setOpen(true)}
          onKeyDown={key}
          placeholder="Find a method"
          spellCheck={false}
          autoComplete="off"
          autoCapitalize="none"
          className="h-full w-0 min-w-0 flex-1 bg-transparent text-[18px] text-bone outline-none placeholder:text-white/50"
        />
        {typed && (
          <button type="button" aria-label="Clear" onClick={() => { type(""); field.current?.focus(); }} className="grid size-11 shrink-0 place-items-center rounded-[10px] text-white/60 transition-colors hover:text-white">
            <X size={19} weight="bold" />
          </button>
        )}
      </form>
      {shown && (
        <ul ref={rows} id={list} role="listbox" className="absolute inset-x-0 top-[calc(100%+8px)] z-40 max-h-[292px] overflow-y-auto overscroll-contain rounded-[14px] border border-white/20 bg-panel p-1.5 [scrollbar-width:thin]">
          {found.map((i, n) => (
            <li key={i} id={`${list}-${n}`} role="option" aria-selected={n === at} onPointerMove={() => n === at || mark(n)} onClick={() => pick(i)} className={`flex min-h-12 cursor-pointer items-center rounded-[10px] px-3.5 text-[18px] font-semibold [overflow-wrap:anywhere] ${n === at ? "bg-blood/25" : ""}`}>
              {METHODS[i].name}
            </li>
          ))}
          {found.length === 0 && <li className="px-3.5 py-3 text-[17px] text-white/75">There is no such method.</li>}
        </ul>
      )}
    </div>
  );
}
