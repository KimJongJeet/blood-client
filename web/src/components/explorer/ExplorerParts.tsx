"use client";

import { ArrowUpRight, CaretRight, Check, Copy } from "@phosphor-icons/react";
import Link from "next/link";
import type React from "react";
import { useEffect, useRef, useState } from "react";
import { externalExplorer } from "@/lib/block";
import { toClipboard } from "@/lib/clipboard";
import { short } from "@/lib/format";
import { ExplorerSearch } from "./ExplorerSearch";

/** Direct cross-check URL on Solana Foundation's official explorer. */
export function solanaExplorerUrl(kind: "block" | "address" | "tx", value: string | number): string {
  return externalExplorer(kind, value);
}

export interface ExplorerCrumb {
  label: string;
  href?: string;
}

export interface ExplorerMetricItem {
  label: string;
  value: React.ReactNode;
  sub?: React.ReactNode;
  tone?: string;
  title?: string;
}

/**
 * Shared container for Blood Explorer detail routes (block, address, transaction).
 * Provides a compact hairline breadcrumb trail and an inline universal search input.
 */
export function ExplorerShell({
  section,
  crumbs,
  showSearch = true,
  children,
  className = "",
}: {
  section?: string;
  crumbs?: ExplorerCrumb[];
  showSearch?: boolean;
  children: React.ReactNode;
  className?: string;
}) {
  const trail: ExplorerCrumb[] = crumbs ?? (section ? [{ label: section }] : []);

  return (
    <main className={`mx-auto w-full max-w-[1440px] px-3.5 py-5 sm:px-5 sm:py-6 ${className}`}>
      <div className="mb-5 flex flex-col gap-3 border-b border-white/10 pb-4 md:flex-row md:items-center md:justify-between">
        <nav
          aria-label="Breadcrumb"
          className="flex min-w-0 items-center gap-1.5 text-[13.5px] leading-none text-white/55"
        >
          <Link
            href="/explorer"
            className="shrink-0 font-medium text-white/75 transition-colors hover:text-white"
          >
            Blood Explorer
          </Link>
          {trail.map((crumb, index) => {
            const isLast = index === trail.length - 1;
            return (
              <span key={`${crumb.label}-${index}`} className="flex min-w-0 items-center gap-1.5">
                <CaretRight size={12} weight="bold" aria-hidden className="shrink-0 text-white/30" />
                {crumb.href && !isLast ? (
                  <Link
                    href={crumb.href}
                    className="truncate font-medium text-white/70 transition-colors hover:text-white"
                  >
                    {crumb.label}
                  </Link>
                ) : (
                  <span className="truncate font-medium text-bone">{crumb.label}</span>
                )}
              </span>
            );
          })}
        </nav>

        {showSearch && (
          <div className="w-full shrink-0 md:w-[340px] lg:w-[420px]">
            <ExplorerSearch compact />
          </div>
        )}
      </div>

      <div className="min-w-0">{children}</div>
    </main>
  );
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

/** Subtle secondary cross-check link to Solana Foundation's official explorer. */
export function ExternalSolanaLink({
  kind,
  value,
  className = "",
}: {
  kind: "block" | "address" | "tx";
  value: string | number;
  className?: string;
}) {
  return (
    <a
      href={solanaExplorerUrl(kind, value)}
      target="_blank"
      rel="noreferrer nofollow"
      className={`inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-[12px] text-white/55 transition-colors hover:text-white/90 ${className}`}
    >
      <span>Solana.com</span>
      <ArrowUpRight size={12} weight="bold" aria-hidden />
    </a>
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
                ? "grid-cols-2 sm:grid-cols-3 lg:grid-cols-6"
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
            <dt className="truncate text-[11.5px] font-medium leading-tight text-white/60">{item.label}</dt>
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

/** Bare typographic transaction kind label — never rendered inside a pill or bordered tag. */
export function ExplorerTxKindLabel({
  kind,
  className = "",
}: {
  kind: string | null | undefined;
  className?: string;
}) {
  const normalized = (kind ?? "").trim().toLowerCase();

  let text = "Tx";
  let tone = "text-white/60";

  if (normalized === "buy") {
    text = "Buy";
    tone = "text-up";
  } else if (normalized === "sell") {
    text = "Sell";
    tone = "text-down";
  } else if (normalized === "launch" || normalized === "birth" || normalized === "create") {
    text = "Launch";
    tone = "text-[#fbbf24]";
  } else if (normalized === "funding" || normalized === "fund") {
    text = "Funding";
    tone = "text-[#60a5fa]";
  } else if (normalized === "transfer") {
    text = "Transfer";
    tone = "text-white/75";
  }

  return (
    <span className={`inline-block whitespace-nowrap font-mono text-[12px] font-semibold tracking-[-0.01em] ${tone} ${className}`}>
      {text}
    </span>
  );
}

/** Inline funder link showing known CEX / Bridge / Mixer attribution cleanly beside the short address. */
export function ExplorerFunderTag({
  address,
  label,
  kind,
  shortEnds = 4,
  className = "",
}: {
  address: string;
  label?: string | null;
  kind?: string | null;
  shortEnds?: number;
  className?: string;
}) {
  const normalizedKind = (kind ?? "").toLowerCase();
  const labelTone =
    normalizedKind === "mixer"
      ? "text-down"
      : normalizedKind === "bridge"
        ? "text-[#fbbf24]"
        : normalizedKind === "cex"
          ? "text-[#60a5fa]"
          : normalizedKind === "bot"
            ? "text-[#c4b5fd]"
            : "text-bone";

  return (
    <Link
      href={`/explorer/address/${address}`}
      title={label ? `${label} (${address})` : address}
      className={`group inline-flex min-w-0 max-w-full items-baseline gap-1.5 transition-colors ${className}`}
    >
      {label ? (
        <>
          <span className={`truncate text-[12.5px] font-semibold leading-tight group-hover:underline ${labelTone}`}>
            {label}
          </span>
          <span className="shrink-0 font-mono text-[11.5px] leading-tight text-white/45 group-hover:text-white/75">
            {short(address, shortEnds)}
          </span>
        </>
      ) : (
        <span className="truncate font-mono text-[12.5px] leading-tight text-white/80 group-hover:text-white">
          {short(address, shortEnds)}
        </span>
      )}
    </Link>
  );
}

/** Minimal obsidian loading state for Blood Explorer panels and detail pages. */
export function ExplorerLoading({
  label = "Loading from Blood node…",
  className = "",
}: {
  label?: string;
  className?: string;
}) {
  return (
    <div
      role="status"
      aria-live="polite"
      className={`flex items-center gap-3 rounded-[14px] border border-white/10 bg-panel px-4 py-8 text-[13.5px] text-white/60 ${className}`}
    >
      <span
        aria-hidden
        className="size-3.5 shrink-0 animate-spin rounded-full border-[1.5px] border-white/15 border-t-blood"
      />
      <span className="truncate">{label}</span>
    </div>
  );
}

/** Clean empty/unavailable state for Blood Explorer tables and detail views. */
export function ExplorerEmpty({
  title,
  detail,
  action,
  className = "",
}: {
  title: string;
  detail?: string;
  action?: React.ReactNode;
  className?: string;
}) {
  return (
    <div className={`px-4 py-10 text-center ${className}`}>
      <p className="text-[14.5px] font-semibold text-bone">{title}</p>
      {detail && <p className="mx-auto mt-1.5 max-w-[46ch] text-[13px] leading-relaxed text-white/50">{detail}</p>}
      {action && <div className="mt-4 flex justify-center">{action}</div>}
    </div>
  );
}
