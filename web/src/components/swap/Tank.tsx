"use client";

import { useState } from "react";
import { DOWN, PURSE } from "@/lib/glyphs";
import type { Token } from "@/lib/token";
import { Pixels } from "../Pixels";
import { clean } from "../trade/Amount";
import { Picker, TokenFace } from "../trade/TokenPicker";
import { Window } from "../Window";
import { KEY, WORDS } from "./Key";

/** Large as long as it fits: a long amount gets smaller, so that all of it can be read. */
const sizeOf = ({ length }: string) => (length > 13 ? "text-[30px]" : length > 9 ? "text-[40px]" : "text-[56px]");
const FIGURE = `${WORDS} h-full w-full min-w-0 flex-1 bg-transparent tabular-nums text-white`;

interface Props {
  /** "You pay". */
  name: string;
  ref: React.Ref<HTMLDivElement>;
  token: Token | null;
  onPick: (token: Token) => void;
  text: string;
  /** Left out where nothing is typed. */
  onType?: (text: string) => void;
  field?: React.Ref<HTMLInputElement>;
  /** What the wallet holds of it, and what happens when all of that is taken. */
  held?: string | null;
  onAll?: () => void;
  dollars: string;
}

/** What stands on the glass of a tank: an amount, its token, and what it is worth. */
export function Tank({ name, ref, token, onPick, text, onType, field, held, onAll, dollars }: Props) {
  return (
    <div ref={ref} className="relative px-[18px] pb-3 pt-[15px]">
      <div className="flex h-9 items-center justify-between gap-4">
        <span className={`${WORDS} text-[25px] text-white/90`}>{name}</span>
        {held && (
          <button type="button" onClick={onAll} aria-label={`Use all of it: ${held} ${token?.symbol}`} className={`${WORDS} group flex h-9 items-center gap-2 text-[23px] tabular-nums text-white/90 hover:text-white`}>
            <Pixels art={PURSE} className="h-[18px] w-[22px]" /> {held}
            <span className={`${KEY} ml-1 h-7 px-2 text-[21px] group-hover:[--edge:#df2f34]`}>Max</span>
          </button>
        )}
      </div>
      <div className="mt-[3px] flex h-[51px] items-center gap-3">
        {onType ? (
          <input
            ref={field}
            value={text}
            onChange={(event) => onType(clean(event.target.value, token ?? { decimals: 9 }))}
            aria-label={`${name}: how much${token ? ` ${token.symbol}` : ""}`}
            inputMode="decimal"
            autoComplete="off"
            placeholder="0"
            className={`${FIGURE} ${sizeOf(text)} outline-none placeholder:text-white/40`}
          />
        ) : (
          <output className={`${FIGURE} ${sizeOf(text)} flex items-center ${text === "0" || text === "…" ? "text-white/40" : ""}`}>{text}</output>
        )}
        <TokenKey token={token} onPick={onPick} label={name} />
      </div>
      <p className={`${WORDS} flex h-6 items-center text-[22px] tabular-nums text-white/85`}>{dollars}</p>
    </div>
  );
}

/** The token with its own picture. It opens the window in which another one is chosen. */
function TokenKey({ token, onPick, label }: { token: Token | null; onPick: (token: Token) => void; label: string }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)} aria-label={token ? `${label}: ${token.symbol}. Choose another token` : label} className={`${KEY} h-12 gap-2.5 px-3 text-[27px] text-white`}>
        {token && <TokenFace token={token} className="size-8 text-[17px]" />}
        <span className="max-w-[9ch] truncate">{token?.symbol ?? "Choose"}</span>
        <Pixels art={DOWN} className="h-[10px] w-[14px] shrink-0" />
      </button>
      <Window open={open} onClose={() => setOpen(false)} title="Choose a token">
        <Picker
          onPick={(picked) => {
            onPick(picked);
            setOpen(false);
          }}
        />
      </Window>
    </>
  );
}
