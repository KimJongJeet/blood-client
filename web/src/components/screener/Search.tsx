"use client";

import { MagnifyingGlass } from "@phosphor-icons/react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useId, useRef, useState } from "react";
import { plain, short } from "@/lib/format";
import { useFound } from "@/lib/market";
import { dollars, percent } from "@/lib/money";
import { web } from "./lines";
import { Face, tone } from "./parts";

const ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const MOST = 20;

/** Finds any coin of Solana and opens its page. */
export function Search({ className }: { className: string }) {
  const router = useRouter();
  const list = useId();
  const [text, setText] = useState("");
  const [open, setOpen] = useState(false);
  const [at, setAt] = useState(0);
  const box = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const { found, busy, failed } = useFound(text);
  const wanted = text.trim();
  const results = wanted.length > 1 ? found.slice(0, MOST) : [];
  const chosen = Math.min(at, Math.max(results.length - 1, 0));
  const shows = open && wanted.length > 1 && (results.length > 0 || !busy);

  useEffect(() => {
    const away = (event: PointerEvent) => { if (!box.current?.contains(event.target as Node)) setOpen(false); };
    // A slash leads here from anywhere on the page.
    const key = (event: KeyboardEvent) => {
      if (event.key !== "/" || event.ctrlKey || event.metaKey || event.altKey || (event.target as HTMLElement).closest("input, textarea, select, [contenteditable]")) return;
      event.preventDefault();
      field.current?.focus();
    };
    addEventListener("pointerdown", away);
    addEventListener("keydown", key);
    return () => {
      removeEventListener("pointerdown", away);
      removeEventListener("keydown", key);
    };
  }, []);
  useEffect(() => {
    if (shows) document.getElementById(`${list}-${chosen}`)?.scrollIntoView({ block: "nearest" });
  }, [shows, chosen, list]);

  const go = (mint: string) => {
    setOpen(false);
    field.current?.blur();
    router.push(`/screener/${mint}`);
  };
  const onKey = (event: React.KeyboardEvent) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      setOpen(true);
      if (results.length) setAt((chosen + (event.key === "ArrowDown" ? 1 : results.length - 1)) % results.length);
    } else if (event.key === "Enter") {
      event.preventDefault();
      if (results.length) go(results[chosen].mint);
      else if (ADDRESS.test(wanted)) go(wanted);
    } else if (event.key === "Escape") {
      if (shows) setOpen(false);
      else {
        setText("");
        field.current?.blur();
      }
    }
  };

  return (
    <div ref={box} className={`relative ${className}`}>
      <label className="flex h-[46px] items-center gap-2.5 rounded-[12px] border border-white/20 bg-panel pl-3.5 pr-2.5 transition-colors focus-within:border-white/60 hover:border-white/35 focus-within:hover:border-white/60">
        <MagnifyingGlass size={19} weight="bold" className="shrink-0 text-white/60" />
        <input
          ref={field}
          role="combobox"
          aria-expanded={shows}
          aria-controls={list}
          aria-activedescendant={shows && results.length ? `${list}-${chosen}` : undefined}
          aria-label="Find any coin on Solana by name, ticker or address"
          value={text}
          onChange={(event) => { setText(event.target.value); setAt(0); setOpen(true); }}
          onFocus={() => setOpen(true)}
          onKeyDown={onKey}
          placeholder="Name, ticker or address"
          spellCheck={false}
          autoComplete="off"
          className="h-full min-w-0 flex-1 bg-transparent text-[16px] outline-none placeholder:text-white/50"
        />
        <kbd aria-hidden className="grid size-6 shrink-0 place-items-center rounded-[6px] border border-white/20 font-sans text-[13px] text-white/55 max-lg:hidden">/</kbd>
      </label>
      {shows && (
        <div className="absolute right-0 top-[calc(100%+8px)] z-30 w-full overflow-hidden rounded-[14px] border border-white/20 bg-panel shadow-[0_24px_60px_rgba(0,0,0,0.8)] lg:w-[480px]">
          <ul id={list} role="listbox" aria-label="Coins" className="max-h-[440px] overflow-y-auto overscroll-contain p-1.5 [scrollbar-width:thin]">
            {results.map((coin, i) => {
              const day = coin.stats["24h"].change;
              const symbol = plain(coin.symbol, 24) || "?";
              return (
                <li key={coin.mint} id={`${list}-${i}`} role="option" aria-selected={i === chosen}>
                  <Link href={`/screener/${coin.mint}`} prefetch={false} tabIndex={-1} onClick={() => setOpen(false)} onPointerMove={() => i !== chosen && setAt(i)} className={`grid h-[54px] grid-cols-[36px_minmax(0,1fr)_auto] items-center gap-3 rounded-[10px] px-2.5 text-[15px] tabular-nums ${i === chosen ? "bg-blood/25" : ""}`}>
                    <Face mint={coin.mint} icon={web(coin.icon)} ours={false} />
                    <span className="min-w-0">
                      <span className="flex items-baseline gap-2"><span className="truncate font-semibold">{symbol}</span><span className="shrink-0 font-mono text-[13px] text-white/45">{short(coin.mint, 4)}</span></span>
                      <span className="block truncate text-[13px] text-white/55">{plain(coin.name, 60)}</span>
                    </span>
                    <span className="text-right">
                      <span className="block font-semibold">{dollars(coin.cap)}</span>
                      <span className={`block text-[13px] ${tone(day)}`}>{percent(day)}</span>
                    </span>
                  </Link>
                </li>
              );
            })}
            {!results.length && <li className="px-4 py-6 text-center text-[15px] text-white/65">{failed ? "There is no answer right now." : `No coin goes by “${wanted.slice(0, 44)}”.`}</li>}
          </ul>
        </div>
      )}
    </div>
  );
}
