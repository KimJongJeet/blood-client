"use client";

import { ArrowUpRight, DiscordLogo, GlobeSimple, TelegramLogo, XLogo } from "@phosphor-icons/react";
import { useState } from "react";
import { part } from "@/lib/forensics/words";
import type { Market } from "@/lib/market";
import { age, percent } from "@/lib/money";
import { useAbout } from "@/lib/more";
import { AddressRow, Quiet, safe, useNow } from "./parts";
import type { Place } from "./pool";

/** The addresses of a coin, when it was made, where it is talked about, and what it says about itself. */
export function CoinInfo({
  mint,
  market,
  place,
  symbol,
  transferFeePct,
}: {
  mint: string;
  market: Market | null;
  place: Place | null;
  symbol: string;
  transferFeePct: number | null;
}) {
  const now = useNow();
  const insiders = market?.insiders ?? null;
  const insidersTone =
    insiders === null ? "" : insiders >= 20 ? "text-down" : insiders >= 8 ? "text-accent" : "";

  const links = [
    { label: "Website", href: safe(market?.links.site), icon: GlobeSimple },
    { label: "X", href: safe(market?.links.x), icon: XLogo },
    { label: "Telegram", href: safe(market?.links.telegram), icon: TelegramLogo },
    { label: "Discord", href: safe(market?.links.discord), icon: DiscordLogo },
  ].filter(
    (item): item is { label: string; href: string; icon: typeof GlobeSimple } => item.href !== null,
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* Copyable canonical on-chain addresses */}
      <dl className="shrink-0 border-b border-white/10 py-1 pl-3 pr-1">
        <AddressRow name="Coin" address={mint} />
        <AddressRow
          name={place?.curve && !market?.pool ? "Curve" : "Pool"}
          address={market?.pool ?? place?.pool ?? null}
        />
        <AddressRow name="Creator" address={market?.maker ?? null} />
      </dl>

      {/* Launch age, insiders share, and transfer tax */}
      <dl className="shrink-0 border-b border-white/10 px-3 py-1.5">
        <FactLine name="Made">
          {market?.made != null && (
            <>
              {day(market.made, now)}{" "}
              <span className="font-normal text-white/65">
                {age((now - market.made) / 1000)} ago
              </span>
            </>
          )}
        </FactLine>
        <FactLine name="Insiders">
          <span className={insidersTone}>
            <Quiet>{part(insiders)}</Quiet>
          </span>
        </FactLine>
        {transferFeePct !== null && (
          <FactLine name="Transfer tax">
            <span className={transferFeePct > 5 ? "text-down" : "text-accent"}>
              {percent(transferFeePct, false)}
            </span>
          </FactLine>
        )}
      </dl>

      {/* Bare external project links when available */}
      {links.length > 0 && (
        <div className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-1.5 border-b border-white/10 px-3 py-2 text-[12.5px]">
          {links.map(({ label, href, icon: Icon }) => (
            <a
              key={label}
              href={href}
              target="_blank"
              rel="noreferrer nofollow"
              className="group inline-flex items-center gap-1 font-medium text-white/75 transition-colors hover:text-white"
            >
              <Icon
                size={13}
                weight="bold"
                aria-hidden
                className="shrink-0 text-white/55 transition-colors group-hover:text-white"
              />
              {label}
              <ArrowUpRight
                size={11}
                weight="bold"
                className="shrink-0 text-white/45 transition-colors group-hover:text-white/80"
              />
            </a>
          ))}
        </div>
      )}

      <AboutSection key={mint} mint={mint} symbol={symbol} />
    </div>
  );
}

/** Formatted creation date: hour for this year, year for older launches. */
function day(at: number, now: number): string {
  const [then, today] = [new Date(at), new Date(now)];
  const more: Intl.DateTimeFormatOptions =
    then.getFullYear() === today.getFullYear()
      ? { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }
      : { year: "numeric" };
  return then.toLocaleString("en-US", { month: "short", day: "numeric", ...more });
}

/** One compact key/value row inside Info & links. */
function FactLine({ name, children }: { name: string; children: React.ReactNode }) {
  return (
    <div className="flex min-h-7 items-center justify-between gap-4 text-[13px]">
      <dt className="shrink-0 text-white/65">{name}</dt>
      <dd className="text-right font-semibold tabular-nums">
        {children || <span className="font-normal text-white/40">-</span>}
      </dd>
    </div>
  );
}

/** Coin description with Show more / Show less toggle. */
function AboutSection({ mint, symbol }: { mint: string; symbol: string }) {
  const says = useAbout(mint);
  const [open, setOpen] = useState(false);
  if (!says) return null;

  return (
    <div className="flex min-h-0 flex-col items-start px-3 py-2.5">
      <h3 className="shrink-0 text-[12.5px] font-semibold text-white/85">About {symbol || "it"}</h3>
      <p
        className={`mt-1 min-h-0 whitespace-pre-line break-words text-[12.5px] leading-relaxed text-white/65 ${
          open ? "xl:overflow-y-auto xl:[scrollbar-width:thin]" : "line-clamp-5"
        }`}
      >
        {says}
      </p>
      {says.length > 180 && (
        <button
          type="button"
          onClick={() => setOpen((prev) => !prev)}
          aria-expanded={open}
          className="mt-1 h-7 shrink-0 text-[12.5px] font-semibold text-accent transition-colors hover:text-white"
        >
          {open ? "Show less" : "Show more"}
        </button>
      )}
    </div>
  );
}
