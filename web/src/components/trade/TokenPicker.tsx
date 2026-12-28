"use client";

import { CaretDown, CircleNotch, MagnifyingGlass } from "@phosphor-icons/react";
import { useState } from "react";
import { useCoin } from "@/lib/coin";
import { useHoldings } from "@/lib/holdings";
import { dollars, nice, SOL_MINT, type Token, toNumber } from "@/lib/token";
import { useCommon, useSearch } from "@/lib/tokens";
import { Window } from "../Window";

/** A token's own picture, and its first letter until that has loaded or when there is none. */
export function TokenFace({ token, className = "size-7" }: { token: Pick<Token, "symbol" | "image">; className?: string }) {
  const [broken, setBroken] = useState<string | null>(null);
  return (
    <span aria-hidden className={`relative grid shrink-0 place-items-center overflow-hidden rounded-full bg-[#2a0b0f] font-display text-accent ${className}`}>
      <span>{token.symbol.replace(/^\$/, "").slice(0, 1).toUpperCase()}</span>
      {token.image && broken !== token.image && (
        <img src={token.image} alt="" referrerPolicy="no-referrer" onError={() => setBroken(token.image)} className="absolute inset-0 size-full bg-black object-cover" />
      )}
    </span>
  );
}

/** The button a token is chosen with, and the window behind it. `offer` says which of the well-known tokens stand in it. */
export function TokenButton({ token, onPick, offer, label }: { token: Token | null; onPick: (token: Token) => void; offer?: (token: Token) => boolean; label: string }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        aria-label={token ? `${label}: ${token.symbol}. Choose another token` : label}
        className="flex h-11 shrink-0 items-center gap-2 rounded-full border border-white/15 bg-[#0b0b0c] pl-2 pr-3 text-[17px] font-[650] transition-colors hover:border-accent/60 hover:bg-[#2b070c]"
      >
        {token ? <TokenFace token={token} className="size-7 text-[15px]" /> : <span className="w-1" />}
        <span className="max-w-[8ch] truncate">{token?.symbol ?? "Choose"}</span>
        <CaretDown size={13} weight="fill" />
      </button>
      <Window open={open} onClose={() => setOpen(false)} title="Choose a token">
        <Picker
          offer={offer}
          onPick={(picked) => {
            onPick(picked);
            setOpen(false);
          }}
        />
      </Window>
    </>
  );
}

function Picker({ onPick, offer = () => true }: { onPick: (token: Token) => void; offer?: (token: Token) => boolean }) {
  const [text, setText] = useState("");
  const common = useCommon().filter(offer);
  const coin = useCoin();
  const held = useHoldings();
  const { found, busy } = useSearch(text);
  const amounts = new Map(held.tokens.map((one) => [one.mint, one.amount]));
  if (held.sol) amounts.set(SOL_MINT, String(held.sol));

  // Our coin stands behind SOL, then what the wallet holds, then what everybody trades.
  const ours: Token[] = coin ? [{ mint: coin.mint, symbol: coin.symbol, name: coin.name, image: coin.image, decimals: 6, newer: true, price: coin.price || null }] : [];
  const start = [...common.slice(0, 1), ...ours, ...held.tokens.filter(({ pool }) => !pool), ...common.slice(1)].filter((one, i, all) => all.findIndex((other) => other.mint === one.mint) === i);
  const list = text.trim() ? found : start;

  return (
    <>
      <label className="relative mt-4 block">
        <span className="sr-only">Name, symbol or address</span>
        <MagnifyingGlass size={21} weight="bold" className="pointer-events-none absolute left-4 top-1/2 -translate-y-1/2 text-white/60" />
        <input
          autoFocus
          value={text}
          onChange={(event) => setText(event.target.value)}
          placeholder="Name or address"
          spellCheck={false}
          autoComplete="off"
          className="h-[52px] w-full rounded-[13px] border border-white/15 bg-well pl-12 pr-4 text-[17px] outline-none placeholder:text-white/50 focus:border-accent"
        />
      </label>
      <ul className="-mx-2 mt-3 min-h-[280px] flex-1 overflow-y-auto overscroll-contain pr-1 [scrollbar-width:thin]">
        {list.map((token) => {
          const amount = amounts.get(token.mint);
          const n = amount ? toNumber(amount, token.decimals) : 0;
          return (
            <li key={token.mint}>
              <button type="button" onClick={() => onPick(token)} className="flex min-h-[62px] w-full items-center gap-3.5 rounded-[13px] px-2 text-left transition-colors hover:bg-blood/20">
                <TokenFace token={token} className="size-10 text-[19px]" />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[17px] font-semibold leading-tight">{token.symbol}</span>
                  <span className="mt-0.5 block truncate text-[15px] text-white/60">{token.name}</span>
                </span>
                <span className="text-right tabular-nums">
                  <span className="block text-[17px] font-semibold leading-tight">{n ? nice(n) : token.price ? price(token.price) : ""}</span>
                  {n > 0 && token.price !== null && <span className="mt-0.5 block text-[15px] text-white/60">{dollars(n * token.price)}</span>}
                </span>
              </button>
            </li>
          );
        })}
        {!list.length && (
          <li className="flex h-[200px] items-center justify-center gap-3 text-[17px] text-white/65">
            {busy ? <><CircleNotch size={22} weight="bold" className="animate-spin text-accent" /> Looking</> : "Nothing by that name"}
          </li>
        )}
      </ul>
    </>
  );
}

const price = (n: number) => (n >= 0.01 ? dollars(n) : `$${nice(n)}`);
