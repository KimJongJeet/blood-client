"use client";

import { MagnifyingGlass, X } from "@phosphor-icons/react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Face } from "@/components/Picture";
import { classifyExplorerQuery } from "@/lib/explorer-read";
import { plain, short } from "@/lib/format";
import type { Market } from "@/lib/market";
import { dollars } from "@/lib/money";
import { readCoins } from "@/lib/ours-read";

const WAIT_MS = 220;
const MOST = 6;

const clean = (raw: string) => raw.replace(/[/?#\\]/g, " ").trim().slice(0, 60);

/** One field for everything there is: a block, a transaction and an address open at once, a coin is picked from a list. */
export function ExplorerSearch({ className = "" }: { className?: string }) {
  const router = useRouter();
  const list = useId();
  const around = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const [text, setText] = useState("");
  const [open, setOpen] = useState(false);
  const [at, setAt] = useState(0);
  const [found, setFound] = useState<{ asked: string; coins: Market[] }>({ asked: "", coins: [] });

  const asked = useMemo(() => classifyExplorerQuery(text), [text]);
  const coin = asked?.kind === "search" && asked.value.length >= 2 ? clean(asked.value) : "";
  const href = asked?.kind === "slot" ? `/explorer/block/${asked.value}` : asked?.kind === "tx" ? `/explorer/tx/${asked.value}` : asked?.kind === "address" ? `/explorer/address/${asked.value}` : null;

  useEffect(() => {
    const away = (event: PointerEvent) => around.current?.contains(event.target as Node) || setOpen(false);
    const slash = (event: KeyboardEvent) => {
      if (event.key !== "/" || event.ctrlKey || event.metaKey || event.altKey || (event.target as HTMLElement | null)?.closest("input, textarea, select, [contenteditable]")) return;
      event.preventDefault();
      field.current?.focus();
      field.current?.select();
    };
    addEventListener("pointerdown", away);
    addEventListener("keydown", slash);
    return () => {
      removeEventListener("pointerdown", away);
      removeEventListener("keydown", slash);
    };
  }, []);

  useEffect(() => {
    if (!coin || coin === "." || coin === "..") return;
    const stop = new AbortController();
    const timer = setTimeout(async () => {
      const coins = await fetch(`/api/market/find/${encodeURIComponent(coin)}`, { cache: "no-store", signal: stop.signal })
        .then(async (answer) => (answer.ok ? (readCoins(await answer.json())?.coins ?? []).slice(0, MOST).map((one) => one.market) : []))
        .catch(() => []);
      if (!stop.signal.aborted) setFound({ asked: coin, coins });
    }, WAIT_MS);
    return () => {
      clearTimeout(timer);
      stop.abort();
    };
  }, [coin]);

  const coins = coin ? found.coins : [];
  const chosen = Math.min(at, Math.max(coins.length - 1, 0));
  const none = coin !== "" && found.asked === coin && coins.length === 0;
  const shown = open && (coins.length > 0 || none);

  const go = (to: string) => {
    setOpen(false);
    field.current?.blur();
    router.push(to);
  };
  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    if (href) go(href);
    else if (coins[chosen]) go(`/explorer/address/${coins[chosen].mint}`);
  };
  const key = (event: React.KeyboardEvent) => {
    if ((event.key === "ArrowDown" || event.key === "ArrowUp") && coins.length) {
      event.preventDefault();
      setOpen(true);
      setAt((chosen + (event.key === "ArrowDown" ? 1 : coins.length - 1)) % coins.length);
    } else if (event.key === "Escape") {
      if (shown) setOpen(false);
      else setText("");
    }
  };

  return (
    <div ref={around} className={`relative w-[calc(100vw-74px)] sm:w-[26rem] ${className}`}>
      <form onSubmit={submit} role="search" className="flex h-[58px] items-center gap-3 rounded-[14px] border border-white/20 bg-black/75 pl-4 pr-1.5 transition-colors focus-within:border-white/45">
        <MagnifyingGlass size={22} weight="bold" aria-hidden className="shrink-0 text-white/60 max-sm:hidden" />
        <input
          ref={field}
          role="combobox"
          aria-expanded={shown}
          aria-controls={list}
          aria-activedescendant={shown && coins.length ? `${list}-${chosen}` : undefined}
          aria-label="Search for an address, a transaction, a block or a coin"
          value={text}
          onChange={(event) => {
            setText(event.target.value);
            setAt(0);
            setOpen(true);
          }}
          onFocus={() => setOpen(true)}
          onKeyDown={key}
          placeholder="Address, block or coin"
          spellCheck={false}
          autoComplete="off"
          className="h-full w-0 min-w-0 flex-1 bg-transparent text-[16px] text-bone outline-none sm:text-[18px] placeholder:text-white/50"
        />
        {text && (
          <button type="button" aria-label="Clear" onClick={() => { setText(""); field.current?.focus(); }} className="grid size-10 shrink-0 place-items-center rounded-[10px] text-white/60 transition-colors hover:text-white">
            <X size={19} weight="bold" />
          </button>
        )}
        <button type="submit" disabled={!href && !coins.length} className="h-[46px] shrink-0 rounded-[11px] bg-blood px-4 text-[17px] sm:px-5 font-[650] text-white transition-opacity disabled:opacity-50">Find it</button>
      </form>

      {shown && (
        <ul id={list} role="listbox" className="absolute inset-x-0 top-[calc(100%+8px)] z-40 max-h-[292px] overflow-y-auto overscroll-contain rounded-[14px] border border-white/20 bg-panel p-1.5 [scrollbar-width:thin]">
          {coins.map((one, i) => (
            <li key={one.mint} id={`${list}-${i}`} role="option" aria-selected={i === chosen} onPointerMove={() => i === chosen || setAt(i)}>
              <Link href={`/explorer/address/${one.mint}`} prefetch={false} onClick={() => setOpen(false)} className={`flex h-14 items-center gap-3 rounded-[10px] px-2.5 ${i === chosen ? "bg-blood/25" : ""}`}>
                <Face mint={one.mint} className="size-10 rounded-[9px]" />
                <span className="min-w-0 flex-1 truncate text-[17px] font-semibold">{plain(one.symbol, 20) || short(one.mint, 4)}</span>
                <span className="figures text-[17px] text-white/75">{dollars(one.cap)}</span>
              </Link>
            </li>
          ))}
          {none && <li className="px-3 py-4 text-[17px] text-white/75">There is no such coin.</li>}
        </ul>
      )}
    </div>
  );
}
