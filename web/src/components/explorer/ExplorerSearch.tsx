"use client";

import { ArrowRight, ArrowUpRight, MagnifyingGlass, X } from "@phosphor-icons/react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Face, tone } from "@/components/screener/parts";
import { classifyExplorerQuery } from "@/lib/explorer-read";
import { count, plain, short } from "@/lib/format";
import type { Market } from "@/lib/market";
import { dollars, percent } from "@/lib/money";
import { readCoins } from "@/lib/ours-read";

const DEBOUNCE_MS = 220;
const MAX_RESULTS = 8;

function safeFindParam(raw: string): string {
  return raw.replace(/[/?#\\]/g, " ").trim().slice(0, 60);
}

/**
 * Universal Blood Explorer command search bar.
 * Classifies slots, transaction signatures, addresses, and live Blood node token queries,
 * supports `/` global keyboard focus, and navigates directly to Explorer or Screener views.
 */
export function ExplorerSearch({
  compact = false,
  className = "",
}: {
  compact?: boolean;
  className?: string;
}) {
  const router = useRouter();
  const listId = useId();
  const containerRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const [text, setText] = useState("");
  const [open, setOpen] = useState(false);
  const [activeIdx, setActiveIdx] = useState(0);
  const [matches, setMatches] = useState<Market[]>([]);
  const [searching, setSearching] = useState(false);
  const [settledQuery, setSettledQuery] = useState("");

  const classified = useMemo(() => classifyExplorerQuery(text), [text]);
  const isTokenSearch = classified?.kind === "search" && classified.value.length >= 2;
  const searchKey = isTokenSearch ? safeFindParam(classified.value) : "";

  // Global `/` shortcut and outside-click dismissal.
  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      if (!containerRef.current?.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.key !== "/" ||
        event.ctrlKey ||
        event.metaKey ||
        event.altKey ||
        (event.target as HTMLElement | null)?.closest("input, textarea, select, [contenteditable]")
      ) {
        return;
      }
      event.preventDefault();
      inputRef.current?.focus();
      inputRef.current?.select();
    };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, []);

  // Debounced live token autocomplete via our Blood node's `/api/market/find/...` endpoint.
  useEffect(() => {
    if (!searchKey || searchKey === "." || searchKey === "..") {
      setMatches([]);
      setSearching(false);
      setSettledQuery("");
      return;
    }

    const controller = new AbortController();
    setSearching(true);
    const timer = setTimeout(async () => {
      try {
        const res = await fetch(`/api/market/find/${encodeURIComponent(searchKey)}`, {
          cache: "no-store",
          signal: controller.signal,
        });
        if (!res.ok) {
          if (!controller.signal.aborted) {
            setMatches([]);
            setSettledQuery(searchKey);
            setSearching(false);
          }
          return;
        }
        const json: unknown = await res.json();
        const parsed = readCoins(json);
        if (!controller.signal.aborted) {
          setMatches((parsed?.coins ?? []).slice(0, MAX_RESULTS).map((c) => c.market));
          setSettledQuery(searchKey);
          setSearching(false);
        }
      } catch {
        if (!controller.signal.aborted) {
          setMatches([]);
          setSettledQuery(searchKey);
          setSearching(false);
        }
      }
    }, DEBOUNCE_MS);

    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [searchKey]);

  const visibleMatches = isTokenSearch ? matches : [];
  const chosenIdx = Math.min(activeIdx, Math.max(visibleMatches.length - 1, 0));

  const showDirectJump =
    open &&
    classified !== null &&
    (classified.kind === "slot" || classified.kind === "tx" || classified.kind === "address");
  const showTokenList =
    open && isTokenSearch && (visibleMatches.length > 0 || (!searching && settledQuery === searchKey));
  const showDropdown = showDirectJump || showTokenList;

  const directHref =
    classified?.kind === "slot"
      ? `/explorer/block/${classified.value}`
      : classified?.kind === "tx"
        ? `/explorer/tx/${classified.value}`
        : classified?.kind === "address"
          ? `/explorer/address/${classified.value}`
          : null;

  const classificationHint =
    classified === null
      ? null
      : classified.kind === "slot"
        ? `Slot #${count(Number(classified.value))}`
        : classified.kind === "tx"
          ? "Transaction"
          : classified.kind === "address"
            ? "Address"
            : classified.value.length >= 2
              ? searching
                ? "Searching…"
                : "Token search"
              : null;

  const navigate = (href: string) => {
    setOpen(false);
    inputRef.current?.blur();
    router.push(href);
  };

  const handleSubmit = (event?: React.FormEvent) => {
    event?.preventDefault();
    if (directHref) {
      navigate(directHref);
      return;
    }
    if (isTokenSearch && visibleMatches.length > 0) {
      navigate(`/explorer/address/${visibleMatches[chosenIdx].mint}`);
    }
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      if (!visibleMatches.length) return;
      event.preventDefault();
      setOpen(true);
      setActiveIdx(
        (chosenIdx + (event.key === "ArrowDown" ? 1 : visibleMatches.length - 1)) % visibleMatches.length,
      );
    } else if (event.key === "Enter") {
      event.preventDefault();
      handleSubmit();
    } else if (event.key === "Escape") {
      if (showDropdown) {
        setOpen(false);
      } else {
        setText("");
        inputRef.current?.blur();
      }
    }
  };

  return (
    <div ref={containerRef} className={`relative min-w-0 ${className}`}>
      <form
        onSubmit={handleSubmit}
        role="search"
        className={`flex items-center gap-2 border border-white/15 bg-panel transition-colors hover:border-white/30 focus-within:border-blood/80 focus-within:hover:border-blood/80 ${
          compact ? "h-[38px] rounded-[10px] pl-3 pr-1.5" : "h-[50px] rounded-[13px] pl-3.5 pr-2"
        }`}
      >
        <MagnifyingGlass
          size={compact ? 16 : 19}
          weight="bold"
          aria-hidden
          className="shrink-0 text-white/50"
        />

        <input
          ref={inputRef}
          type="text"
          role="combobox"
          aria-expanded={showDropdown}
          aria-controls={listId}
          aria-activedescendant={
            showTokenList && visibleMatches.length > 0 ? `${listId}-${chosenIdx}` : undefined
          }
          aria-label="Search Solana slot, transaction signature, wallet address, or token"
          value={text}
          onChange={(event) => {
            setText(event.target.value);
            setActiveIdx(0);
            setOpen(true);
          }}
          onFocus={() => setOpen(true)}
          onKeyDown={handleKeyDown}
          placeholder={compact ? "Slot, tx, address, or token…" : "Search slot, tx, address, or token…"}
          spellCheck={false}
          autoComplete="off"
          className={`h-full min-w-0 flex-1 bg-transparent text-bone outline-none placeholder:text-white/45 ${
            compact ? "text-[13.5px]" : "text-[15px] sm:text-[15.5px]"
          }`}
        />

        {classificationHint && !compact && (
          <span className="hidden shrink-0 font-mono text-[11.5px] font-medium text-white/50 sm:inline">
            {classificationHint}
          </span>
        )}

        {text.length > 0 && (
          <button
            type="button"
            onClick={() => {
              setText("");
              setMatches([]);
              setOpen(false);
              inputRef.current?.focus();
            }}
            aria-label="Clear search"
            className="grid size-6 shrink-0 place-items-center rounded-[6px] text-white/45 transition-colors hover:bg-white/[0.07] hover:text-white"
          >
            <X size={13} weight="bold" />
          </button>
        )}

        {directHref ? (
          <button
            type="submit"
            className={`inline-flex shrink-0 items-center gap-1 rounded-[8px] bg-blood font-semibold text-white transition-colors hover:bg-[#e02433] ${
              compact ? "h-7 px-2.5 text-[12px]" : "h-8 px-3 text-[13px]"
            }`}
          >
            <span>Go</span>
            <ArrowRight size={13} weight="bold" aria-hidden />
          </button>
        ) : (
          !text && (
            <span
              aria-hidden
              className={`hidden shrink-0 select-none pr-1 font-mono text-white/40 lg:inline ${
                compact ? "text-[11px]" : "text-[12px]"
              }`}
            >
              /
            </span>
          )
        )}
      </form>

      {showDropdown && (
        <div
          id={listId}
          role="listbox"
          aria-label="Explorer search results"
          className={`absolute top-[calc(100%+6px)] z-40 overflow-hidden rounded-[12px] border border-white/15 bg-panel shadow-[0_24px_60px_rgba(0,0,0,0.85)] ${
            compact ? "right-0 w-full md:w-[440px]" : "inset-x-0"
          }`}
        >
          {showDirectJump && classified && directHref && (
            <div className="p-1.5">
              <div className="flex items-center justify-between gap-2 rounded-[9px] bg-white/[0.04] px-3 py-2.5">
                <Link
                  href={directHref}
                  onClick={() => setOpen(false)}
                  className="group flex min-w-0 flex-1 items-center gap-2.5"
                >
                  <span className="shrink-0 font-mono text-[11.5px] font-semibold text-accent">
                    {classified.kind === "slot"
                      ? "SLOT"
                      : classified.kind === "tx"
                        ? "TX"
                        : "ADDR"}
                  </span>
                  <span className="min-w-0 truncate font-mono text-[13px] text-bone group-hover:underline">
                    {classified.kind === "slot"
                      ? `#${count(Number(classified.value))}`
                      : short(classified.value, compact ? 8 : 12)}
                  </span>
                </Link>

                <div className="flex shrink-0 items-center gap-2">
                  {classified.kind === "address" && (
                    <Link
                      href={`/screener/${classified.value}`}
                      onClick={() => setOpen(false)}
                      className="inline-flex items-center gap-1 rounded-[7px] border border-white/12 px-2 py-1 text-[12px] font-medium text-white/70 transition-colors hover:border-white/25 hover:bg-white/[0.05] hover:text-white"
                    >
                      <span>Chart</span>
                      <ArrowUpRight size={12} weight="bold" aria-hidden />
                    </Link>
                  )}
                  <Link
                    href={directHref}
                    onClick={() => setOpen(false)}
                    className="inline-flex items-center gap-1 text-[12px] font-semibold text-white/80 transition-colors hover:text-white"
                  >
                    <span>Inspect</span>
                    <ArrowRight size={12} weight="bold" aria-hidden />
                  </Link>
                </div>
              </div>
            </div>
          )}

          {showTokenList && (
            <ul className="max-h-[380px] overflow-y-auto overscroll-contain p-1.5 [scrollbar-width:thin]">
              {visibleMatches.map((coin, idx) => {
                const change24h = coin.stats["24h"].change;
                const symbol = plain(coin.symbol, 20) || "?";
                const name = plain(coin.name, 48);
                const selected = idx === chosenIdx;

                return (
                  <li
                    key={coin.mint}
                    id={`${listId}-${idx}`}
                    role="option"
                    aria-selected={selected}
                    onPointerMove={() => idx !== chosenIdx && setActiveIdx(idx)}
                    className={`flex items-center gap-2.5 rounded-[9px] px-2.5 py-2 transition-colors ${
                      selected ? "bg-blood/20" : "hover:bg-white/[0.04]"
                    }`}
                  >
                    <Link
                      href={`/explorer/address/${coin.mint}`}
                      prefetch={false}
                      onClick={() => setOpen(false)}
                      className="flex min-w-0 flex-1 items-center gap-2.5"
                    >
                      <Face mint={coin.mint} icon={coin.icon} ours className="size-8 rounded-[7px]" />
                      <span className="min-w-0 flex-1">
                        <span className="flex items-baseline gap-2">
                          <span className="truncate text-[13.5px] font-semibold text-bone">{symbol}</span>
                          <span className="shrink-0 font-mono text-[11.5px] text-white/45">
                            {short(coin.mint, 4)}
                          </span>
                        </span>
                        <span className="block truncate text-[12px] text-white/55">{name}</span>
                      </span>
                      <span className="shrink-0 text-right tabular-nums">
                        <span className="block text-[13px] font-semibold text-bone">
                          {dollars(coin.cap)}
                        </span>
                        <span className={`block text-[11.5px] ${tone(change24h)}`}>
                          {percent(change24h)}
                        </span>
                      </span>
                    </Link>

                    <Link
                      href={`/screener/${coin.mint}`}
                      prefetch={false}
                      onClick={() => setOpen(false)}
                      title={`Open ${symbol} chart in Blood Screener`}
                      className="inline-flex h-7 shrink-0 items-center gap-1 rounded-[7px] border border-white/12 px-2 text-[11.5px] font-medium text-white/65 transition-colors hover:border-white/30 hover:bg-white/[0.06] hover:text-white"
                    >
                      <span>Chart</span>
                      <ArrowUpRight size={11} weight="bold" aria-hidden />
                    </Link>
                  </li>
                );
              })}

              {visibleMatches.length === 0 && !searching && (
                <li className="px-3 py-5 text-center text-[13px] text-white/55">
                  No tracked token matched “{searchKey.slice(0, 32)}”. Paste a slot, signature, or address to inspect directly.
                </li>
              )}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
