"use client";

import type { Icon } from "@phosphor-icons/react";
import styles from "./docs.module.css";

/** A button under a drawing. `on` marks the choice that is in force. */
export function Press({ onClick, on, icon: Sign, disabled, children }: { onClick: () => void; on?: boolean; icon?: Icon; disabled?: boolean; children: React.ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={on}
      disabled={disabled}
      className={`inline-flex h-11 items-center gap-2 whitespace-nowrap rounded-[11px] border px-4 text-[16px] font-semibold transition-colors disabled:opacity-40 ${on ? "border-blood bg-blood text-white" : "border-white/20 bg-white/[0.04] text-white/90 hover:border-accent hover:bg-blood/25"}`}
    >
      {Sign && <Sign size={19} weight="bold" />}
      {children}
    </button>
  );
}

/** A slider in the form of a vein. */
export function Vein({ label, value, max, min = 0, onChange, text }: { label: string; value: number; min?: number; max: number; onChange: (value: number) => void; text?: string }) {
  const at = (value - min) / (max - min);
  return (
    <input
      type="range"
      aria-label={label}
      aria-valuetext={text}
      min={min}
      max={max}
      value={value}
      onChange={(event) => onChange(Number(event.target.value))}
      className={`${styles.vein} w-full min-w-0`}
      style={{ "--at": `calc(14px + ${at} * (100% - 28px))` } as React.CSSProperties}
    />
  );
}
