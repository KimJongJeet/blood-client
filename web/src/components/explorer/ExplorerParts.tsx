"use client";

import { Check, Copy } from "@phosphor-icons/react";
import type React from "react";
import { useEffect, useRef, useState } from "react";
import { toClipboard } from "@/lib/clipboard";
import { short } from "@/lib/format";

export interface ExplorerMetricItem {
  label: string;
  value: React.ReactNode;
  sub?: React.ReactNode;
  tone?: string;
  title?: string;
}

/** Crisp 1-click copy button for slots, hashes, addresses, and signatures with check feedback. */
export function CopyHashButton({
  value,
  label,
  size = 14,
  className = "",
  compactMobile = false,
}: {
  value: string;
  label?: string;
  size?: number;
  className?: string;
  compactMobile?: boolean;
}) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => () => clearTimeout(timer.current), []);

  const handleCopy = async () => {
    if (!value) return;
    if (!(await toClipboard(value))) return;
    setCopied(true);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(false), 1500);
  };

  if (label) {
    return (
      <button
        type="button"
        onClick={handleCopy}
        aria-label={copied ? `Copied ${label}` : `Copy ${label}`}
        title={copied ? "Copied" : `Copy ${value}`}
        className={`inline-flex h-7 shrink-0 items-center gap-1.5 rounded-[7px] border border-white/12 bg-white/[0.02] text-[12px] font-medium transition-colors hover:border-white/25 hover:bg-white/[0.06] ${
          compactMobile ? "px-2 sm:px-2.5" : "px-2.5"
        } ${copied ? "border-up/40 text-up" : "text-white/65 hover:text-white"} ${className}`}
      >
        {copied ? <Check size={size} weight="bold" aria-hidden /> : <Copy size={size} weight="bold" aria-hidden />}
        <span className={compactMobile ? "hidden sm:inline" : undefined}>{copied ? "Copied" : label}</span>
      </button>
    );
  }

  return (
    <button
      type="button"
      onClick={handleCopy}
      aria-label={copied ? "Copied to clipboard" : `Copy ${value}`}
      title={copied ? "Copied" : `Copy ${short(value, 6)}`}
      className={`inline-grid size-7 shrink-0 place-items-center rounded-[7px] transition-colors hover:bg-white/[0.08] ${
        copied ? "text-up" : "text-white/45 hover:text-white"
      } ${className}`}
    >
      {copied ? <Check size={size} weight="bold" aria-hidden /> : <Copy size={size} weight="bold" aria-hidden />}
    </button>
  );
}

/** Hairline-divided KPI strip matching Blood Client's terminal telemetry aesthetic. */
export function ExplorerMetricStrip({
  items,
  className = "",
}: {
  items: ExplorerMetricItem[];
  className?: string;
}) {
  const count = items.length;
  const gridCols =
    count <= 1
      ? "grid-cols-1"
      : count === 2
        ? "grid-cols-2"
        : count === 3
          ? "grid-cols-1 sm:grid-cols-3"
          : count === 4
            ? "grid-cols-2 lg:grid-cols-4"
            : count === 5
              ? "grid-cols-2 lg:grid-cols-5"
              : count === 6
                ? "grid-cols-2 sm:grid-cols-3 xl:grid-cols-6"
                : "grid-cols-2 sm:grid-cols-3 lg:grid-cols-4";

  const anySub = items.some((item) => item.sub !== undefined && item.sub !== null && item.sub !== "");

  return (
    <dl
      className={`grid gap-px overflow-hidden rounded-[12px] border border-white/10 bg-white/10 ${gridCols} ${className}`}
    >
      {items.map((item, idx) => {
        const spanClass = count === 5 && idx === 0 ? "max-lg:col-span-2" : "";
        const hasSub = item.sub !== undefined && item.sub !== null && item.sub !== "";
        return (
          <div
            key={`${item.label}-${idx}`}
            title={item.title}
            className={`flex min-w-0 flex-col justify-start bg-panel px-3.5 py-3 sm:px-4 sm:py-3.5 ${spanClass}`}
          >
            <dt className="truncate text-[12px] font-medium leading-tight text-white/60">{item.label}</dt>
            <dd
              className={`mt-1.5 truncate font-display text-[19px] font-bold leading-none tabular-nums tracking-[-0.025em] sm:text-[22px] ${
                item.tone ?? "text-bone"
              }`}
            >
              {item.value}
            </dd>
            {anySub && (
              <p className="mt-1.5 min-h-[15px] truncate text-[12px] leading-tight tabular-nums text-white/60">
                {hasSub ? item.sub : "\u00A0"}
              </p>
            )}
          </div>
        );
      })}
    </dl>
  );
}

/** Standard Blood Explorer dark panel section with hairline header bar. */
export function ExplorerSection({
  title,
  right,
  children,
  className = "",
  bodyClassName = "",
}: {
  title: React.ReactNode;
  right?: React.ReactNode;
  children: React.ReactNode;
  className?: string;
  bodyClassName?: string;
}) {
  return (
    <section className={`overflow-hidden rounded-[14px] border border-white/10 bg-panel ${className}`}>
      <header className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-white/10 bg-white/[0.025] px-4 py-2.5">
        <h2 className="text-[14px] font-semibold tracking-[-0.01em] text-bone">{title}</h2>
        {right !== undefined && right !== null && (
          <div className="flex flex-wrap items-center gap-2 text-[12.5px] text-white/65">{right}</div>
        )}
      </header>
      <div className={`min-w-0 ${bodyClassName}`}>{children}</div>
    </section>
  );
}
