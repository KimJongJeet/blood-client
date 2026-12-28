"use client";

import type { Token } from "@/lib/token";

/** What may stand in the field: digits, one point, and no more places than the token has. */
export function clean(text: string, { decimals }: Pick<Token, "decimals">): string {
  const [whole, ...rest] = text.replaceAll(",", ".").replace(/[^\d.]/g, "").split(".");
  const start = whole.replace(/^0+(?=\d)/, "").slice(0, 15);
  return rest.length ? `${start || "0"}.${rest.join("").slice(0, decimals)}` : start;
}

const SIZE = "figures w-full min-w-0 bg-transparent text-[clamp(1.75rem,8vw,2.375rem)] !font-semibold";

/** The field an amount is typed into. */
export function AmountField({ value, onChange, token, label, ref }: { value: string; onChange: (text: string) => void; token: Pick<Token, "decimals">; label: string; ref?: React.Ref<HTMLInputElement> }) {
  return (
    <input
      ref={ref}
      value={value}
      onChange={(event) => onChange(clean(event.target.value, token))}
      aria-label={label}
      inputMode="decimal"
      autoComplete="off"
      placeholder="0"
      className={`${SIZE} h-[1.2em] flex-1 outline-none placeholder:text-white/45`}
    />
  );
}

/** An amount in the size of the field, where nothing is typed. */
export function AmountText({ children, faint = false }: { children: React.ReactNode; faint?: boolean }) {
  return <span className={`${SIZE} h-[1.2em] flex-1 truncate !leading-[1.2] transition-opacity duration-200 ${faint ? "text-white/45" : ""}`}>{children}</span>;
}
