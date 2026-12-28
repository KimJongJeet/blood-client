"use client";

import { dollars, fromUnits, nice, SOL_MINT, type Token, toNumber, toUnits } from "@/lib/token";
import { Glass } from "../Glass";
import { AmountField } from "./Amount";
import { TokenButton, TokenFace } from "./TokenPicker";

/** How high the blood stands when nothing is typed. */
export const LOW = 0.09;

/** The most of a token that a wallet can use: some SOL has to stay, for fees and new accounts. */
export const usable = ({ mint }: Token, balance: bigint, keep: bigint) => (mint !== SOL_MINT ? balance : balance > keep ? balance - keep : 0n);

/** How high the blood stands for an amount: its part of what the wallet holds, or a step up for every ten times the dollars. */
export function levelOf(units: bigint, balance: bigint | null, worth: number): number {
  if (!units) return LOW;
  return Math.min(balance ? 0.15 + 0.85 * (Number(units) / Number(balance)) : 0.2 + 0.2 * Math.log10(1 + worth), 1);
}

interface Props {
  /** "You pay". */
  name: string;
  token: Token | null;
  text: string;
  onType: (text: string) => void;
  /** Left out where the token cannot be another one. */
  onPick?: (token: Token) => void;
  /** Which of the well-known tokens stand in the window. All of them if this is left out. */
  offer?: (token: Token) => boolean;
  balance: bigint | null;
  /** How much of the balance can be used. */
  most: bigint;
  price: number | null;
  level: number;
  seconds?: number;
  className?: string;
  field?: React.Ref<HTMLInputElement>;
  children?: React.ReactNode;
}

/** A glass that an amount of a token is typed into. */
export function AmountGlass({ name, token, text, onType, onPick, offer, balance, most, price, level, seconds, className, field, children }: Props) {
  const amount = token ? toNumber(toUnits(text, token.decimals), token.decimals) : 0;
  const held = token && balance !== null ? nice(toNumber(balance, token.decimals)) : null;
  return (
    <Glass share={level} seconds={seconds} className={className}>
      <p className="flex min-h-6 items-center justify-between gap-4 text-[15px] font-[550] text-white/80">
        {name}
        {token && held !== null && (
          <button type="button" onClick={() => onType(most > 0n ? fromUnits(most, token.decimals) : "")} aria-label={`Use all of it: ${held} ${token.symbol}`} className="-my-1 flex min-h-9 items-center gap-2 tabular-nums transition-colors hover:text-white">
            {held} <span className="rounded-md bg-white/14 px-1.5 py-0.5 text-[14px] font-semibold text-white">Max</span>
          </button>
        )}
      </p>
      <div className="mt-1 flex items-center gap-3">
        <AmountField ref={field} value={text} onChange={onType} token={token ?? { decimals: 9 }} label={`${name}: how much${token ? ` ${token.symbol}` : ""}`} />
        {onPick ? (
          <TokenButton token={token} onPick={onPick} offer={offer} label={name} />
        ) : (
          token && <span className="flex h-11 shrink-0 items-center gap-2 text-[17px] font-[650]"><TokenFace token={token} className="size-7 text-[15px]" /> <span className="max-w-[9ch] truncate">{token.symbol}</span></span>
        )}
      </div>
      <p className="mt-0.5 min-h-6 text-[15px] tabular-nums text-white/80">{amount && price ? dollars(amount * price) : ""}</p>
      {children}
    </Glass>
  );
}
