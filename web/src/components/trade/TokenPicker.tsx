"use client";

import { CaretDown } from "@phosphor-icons/react";
import { useState } from "react";
import { useCoin } from "@/lib/coin";
import { GLYPHS } from "@/lib/glyphs";
import { useHoldings } from "@/lib/holdings";
import { dollars, nice, SOL_MINT, type Token, toNumber } from "@/lib/token";
import { useCommon, useSearch } from "@/lib/tokens";
import { Picture } from "../Picture";
import { Pixels } from "../Pixels";
import { Drops, FIELD, ROW, WORDS } from "../swap/Key";
import { PixelWindow } from "../Window";

/** A token's own picture, and its first letter until that has loaded or when there is none. */
export const TokenFace = ({ token, className = "size-7" }: { token: Pick<Token, "mint" | "symbol">; className?: string }) => (
  <Picture mint={token.mint} className={`rounded-full bg-[#2a0b0f] font-display text-accent ${className}`}>
    <span>{token.symbol.replace(/^\$/, "").slice(0, 1).toUpperCase()}</span>
  </Picture>
);

/** The button a token is chosen with, and the window behind it. */
export function TokenButton({ token, onPick, label }: { token: Token | null; onPick: (token: Token) => void; label: string }) {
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
      <TokenWindow open={open} onClose={() => setOpen(false)} onPick={onPick} />
    </>
  );
}

/** The window in which a token is chosen. It closes with that. */
export function TokenWindow({ open, onClose, onPick }: { open: boolean; onClose: () => void; onPick: (token: Token) => void }) {
  return (
    <PixelWindow open={open} onClose={onClose} title="Choose a token">
      <Picker
        onPick={(picked) => {
          onPick(picked);
          onClose();
        }}
      />
    </PixelWindow>
  );
}

function Picker({ onPick }: { onPick: (token: Token) => void }) {
  const [text, setText] = useState("");
  const common = useCommon();
  const coin = useCoin();
  const held = useHoldings();
  const { found, busy, failed } = useSearch(text);
  const amounts = new Map(held.tokens.map((one) => [one.mint, one.amount]));
  if (held.sol) amounts.set(SOL_MINT, String(held.sol));

  // Our coin stands behind SOL, then what the wallet holds, then what everybody trades.
  const ours: Token[] = coin ? [{ mint: coin.mint, symbol: coin.symbol, name: coin.name, image: coin.image, decimals: 6, newer: true, price: coin.price || null }] : [];
  const start = [...common.slice(0, 1), ...ours, ...held.tokens.filter(({ pool }) => !pool), ...common.slice(1)].filter((one, i, all) => all.findIndex((other) => other.mint === one.mint) === i);
  const list = text.trim() ? found : start;

  return (
    <>
      <label className="relative mt-[15px] block px-0.5">
        <span className="sr-only">Name, symbol or address</span>
        <Pixels art={GLYPHS["/explorer"]} className="pointer-events-none absolute left-3.5 top-1/2 size-[22px] -translate-y-1/2" />
        <input data-first value={text} onChange={(event) => setText(event.target.value)} placeholder="Name or address" spellCheck={false} autoComplete="off" className={`${FIELD} h-12 pl-12 font-pixel text-[25px]`} />
      </label>
      {/* As high for one token as for many: the window stands still while somebody types. */}
      <ul className="-mr-2 mt-3 grid h-[574px] min-h-0 content-start gap-2 overflow-y-auto overscroll-contain p-0.5 pr-2 [scrollbar-color:#6e1021_transparent] [scrollbar-width:thin]">
        {list.map((token) => {
          const amount = amounts.get(token.mint);
          const n = amount ? toNumber(amount, token.decimals) : 0;
          return (
            <li key={token.mint} className="min-w-0">
              <button type="button" onClick={() => onPick(token)} className={`${ROW} h-[60px]`}>
                <TokenFace token={token} className="size-10 text-[19px]" />
                <span className="min-w-0 flex-1">
                  <span className={`${WORDS} block truncate text-[27px]`}>{token.symbol}</span>
                  <span className="block truncate text-[15px] leading-5 text-white/60 group-hover:text-white/85">{token.name}</span>
                </span>
                <span className="text-right tabular-nums">
                  <span className={`${WORDS} block text-[25px]`}>{n ? nice(n) : token.price ? price(token.price) : ""}</span>
                  {n > 0 && token.price !== null && <span className="block text-[15px] leading-5 text-white/60 group-hover:text-white/85">{dollars(n * token.price)}</span>}
                </span>
              </button>
            </li>
          );
        })}
        {!list.length && (
          <li className={`${WORDS} flex h-[200px] items-center justify-center gap-4 text-[25px] text-white/75`}>
            {busy ? <><span className="text-accent"><Drops /></span> Looking</> : (failed ?? "Nothing by that name")}
          </li>
        )}
      </ul>
    </>
  );
}

const price = (n: number) => (n >= 0.01 ? dollars(n) : `$${nice(n)}`);
