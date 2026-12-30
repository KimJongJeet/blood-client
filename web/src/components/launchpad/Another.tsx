"use client";

import { CircleNotch, MagnifyingGlass, X } from "@phosphor-icons/react";
import { useState } from "react";
import type { Coin } from "@/lib/launchpad-form";
import { price } from "@/lib/money";
import { useSearch } from "@/lib/tokens";
import { TokenFace } from "../trade/TokenPicker";

type Props<T extends Coin> = {
  /** The coin as it is taken, or one plain sentence thrown that says why it cannot be. */
  allowed: (coin: Coin) => Promise<T>;
  /** Coins that stand there before anybody has typed. */
  first?: Coin[];
  onPick: (coin: T) => void;
  onClose: () => void;
};

/** A field that finds any coin of pump.fun by its name, its ticker or its address. */
export function Another<T extends Coin>({ allowed, first = [], onPick, onClose }: Props<T>) {
  const [text, setText] = useState("");
  const [asked, setAsked] = useState<string | null>(null);
  const [no, setNo] = useState<string | null>(null);
  const { found, busy, failed } = useSearch(text);

  const words = text.trim().replace(/^\$/, "").toLowerCase();
  // Whoever types a ticker means the coin that has it, and not the first one with these letters somewhere.
  const rank = ({ mint, symbol, name }: Coin) => ([mint, symbol].some((one) => one.toLowerCase() === words) ? 0 : symbol.toLowerCase().startsWith(words) ? 1 : `${symbol} ${name}`.toLowerCase().includes(words) ? 2 : 3);
  const near = words ? first.filter((coin) => rank(coin) < 3).sort((a, b) => rank(a) - rank(b)) : first;
  const others = words ? found.filter(({ mint }) => !near.some((coin) => coin.mint === mint)) : [];
  // Many coins share a name. What one of them costs tells them apart.
  const rows: (Coin & { price?: number | null })[] = [...near, ...others];

  const pick = async ({ mint, symbol, name }: Coin) => {
    setNo(null);
    setAsked(mint);
    try {
      onPick(await allowed({ mint, symbol, name }));
    } catch (error) {
      setNo(error instanceof Error ? error.message : "There is no answer right now.");
      setAsked(null);
    }
  };

  return (
    <div className="relative" onKeyDown={(event) => event.key === "Escape" && (event.preventDefault(), event.stopPropagation(), onClose())}>
      <div className="pixel-box flex h-11 items-center gap-2.5 pl-3.5 focus-within:[--edge:#ff8470]">
        <MagnifyingGlass size={19} weight="bold" aria-hidden className="shrink-0 text-white/70" />
        <input autoFocus value={text} onChange={(event) => (setText(event.target.value), setNo(null))} aria-label="Find a coin" placeholder="Name or address" spellCheck={false} autoComplete="off" className="h-full w-0 min-w-0 flex-1 bg-transparent text-[16px] outline-none placeholder:text-white/60" />
        <button type="button" onClick={onClose} aria-label="Back" className="grid size-11 shrink-0 place-items-center text-white/75 transition-colors hover:text-white"><X size={18} weight="bold" /></button>
      </div>
      {(words || near.length > 0) && (
        <div className="pixel-box mt-2.5 max-h-[232px] overflow-y-auto overscroll-contain py-1 [scrollbar-width:thin] xl:absolute xl:inset-x-0 xl:top-full xl:z-20 xl:max-h-[224px]">
          {no && <p role="alert" className="px-3.5 py-2 text-[16px] text-white">{no}</p>}
          {rows.map((coin) => (
            <button key={coin.mint} type="button" disabled={asked !== null} onClick={() => void pick(coin)} className="flex h-[56px] w-full items-center gap-3 px-3 text-left transition-colors hover:bg-blood/25">
              <TokenFace token={coin} className="size-9 text-[17px]" />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[16px] font-semibold leading-tight">{coin.symbol}</span>
                <span className="block truncate text-[15px] leading-snug text-white/70">{coin.name}</span>
              </span>
              {asked === coin.mint ? <CircleNotch size={19} weight="bold" className="shrink-0 animate-spin text-accent" /> : coin.price ? <span className="figures shrink-0 text-[16px]">{price(coin.price)}</span> : null}
            </button>
          ))}
          {!rows.length && <p className="flex h-[56px] items-center px-3.5 text-[16px] text-white/75">{busy ? "Looking" : (failed ?? "Nothing by that name")}</p>}
        </div>
      )}
    </div>
  );
}
