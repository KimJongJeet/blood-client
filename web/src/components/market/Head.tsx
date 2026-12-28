"use client";

import {
  ArrowLeft,
  ArrowRight,
  Check,
  Compass,
  Copy,
  DiscordLogo,
  GlobeSimple,
  type Icon,
  Pill,
  SealCheck,
  TelegramLogo,
  XLogo,
} from "@phosphor-icons/react";
import Link from "next/link";
import { elsewhere } from "@/lib/block";
import { buyAt } from "@/lib/coin";
import { plain, short } from "@/lib/format";
import type { Market } from "@/lib/market";
import { age, amount, dollars, percent } from "@/lib/money";
import type { SafetyReport } from "@/lib/more";
import type { Pools } from "@/lib/more-read";
import type { Token } from "@/lib/token";
import { Star } from "../screener/Star";
import { Change, Face, many, Price, Quiet, safe, Tick, useCopy, useNow } from "./parts";
import type { Place } from "./pool";

const ICON_BTN =
  "grid size-7 shrink-0 place-items-center rounded-[7px] text-white/55 transition-colors hover:bg-[#2b070c] hover:text-white focus-visible:-outline-offset-2";

export const fromPump = (market: Market | null) => /pump/i.test(market?.launchpad ?? "");

function formatTax(pct: number): string {
  if (pct < 0.01) return "<0.01%";
  return `${Number(pct.toFixed(2))}%`;
}

/** High-density Blood trading terminal header strip with identity, telemetry KPIs, and ATH drawdown. */
export function Head({
  mint,
  market,
  token,
  place,
  pools,
  ath,
  safety,
}: {
  mint: string;
  market: Market | null;
  token: Token | null;
  place: Place | null;
  pools?: Pools | null;
  ath?: number | null;
  safety?: SafetyReport | null;
}) {
  const now = useNow();
  const name = plain(market?.name ?? token?.name ?? "", 60) || "-";
  const symbol = plain(market?.symbol ?? token?.symbol ?? "", 20);
  const primary = symbol || name;
  const showName = Boolean(symbol && name !== "-");

  const site = safe(market?.links.site);
  const x = safe(market?.links.x);
  const telegram = safe(market?.links.telegram);
  const discord = safe(market?.links.discord);
  const isPump = fromPump(market);

  const ageLabel = market?.made != null ? age((now - market.made) / 1000) : null;
  const holdersLabel =
    market?.holders != null
      ? `${many(market.holders)} ${market.holders === 1 ? "holder" : "holders"}`
      : null;
  const venue = place?.dex || market?.launchpad || null;
  const venueLabel =
    venue && place?.symbol
      ? `${venue} / ${place.symbol}`
      : venue || (place?.symbol ? `/${place.symbol}` : null);
  const transferFeePct =
    safety?.transferFeePct != null && Number.isFinite(safety.transferFeePct) && safety.transferFeePct > 0
      ? safety.transferFeePct
      : null;

  const metaItems: { key: string; content: React.ReactNode; title?: string; className?: string }[] = [];
  if (ageLabel) {
    metaItems.push({
      key: "age",
      content: ageLabel,
      title: `Created ${ageLabel} ago`,
      className: "tabular-nums text-white/75",
    });
  }
  if (holdersLabel) {
    metaItems.push({
      key: "holders",
      content: holdersLabel,
      className: "tabular-nums",
    });
  }
  if (venueLabel) {
    metaItems.push({
      key: "venue",
      content: venueLabel,
      className: "truncate max-w-[180px]",
    });
  }
  if (market?.mayhem) {
    metaItems.push({
      key: "mayhem",
      content: "Mayhem",
      title: "Launched in pump.fun mayhem mode",
      className: "font-medium text-accent",
    });
  }
  if (transferFeePct !== null) {
    metaItems.push({
      key: "tax",
      content: `Tax ${formatTax(transferFeePct)}`,
      title: "Token transfer fee applied on buys, sells, and transfers",
      className: "font-medium tabular-nums text-accent",
    });
  }

  const liquidity = pools?.liquidity ?? market?.liquidity ?? null;
  const feesText =
    market?.fees != null && Number.isFinite(market.fees) ? `${amount(market.fees)} SOL` : "-";
  const change24h = market?.stats["24h"].change;

  const athCap = ath != null && Number.isFinite(ath) && ath > 0 ? ath : 0;
  const liveCap = market?.cap != null && Number.isFinite(market.cap) && market.cap > 0 ? market.cap : 0;
  const bestAth = Math.max(athCap, liveCap) || null;
  const athRatio = bestAth && liveCap > 0 ? Math.min(Math.max(liveCap / bestAth, 0), 1) : null;
  const athDrawdownPct = athRatio != null ? (athRatio - 1) * 100 : null;
  const nearAth = athRatio != null && athRatio >= 0.98;
  const athDropLabel =
    athRatio == null
      ? null
      : nearAth
        ? "ATH"
        : (1 - athRatio) * 100 >= 99.5
          ? "-99.9%"
          : `-${Math.round((1 - athRatio) * 100)}%`;

  return (
    <section aria-label={name} className="@container card overflow-hidden">
      <div className="flex flex-col @[1120px]:flex-row @[1120px]:items-stretch">
        {/* Left identity cluster */}
        <div className="flex min-w-0 flex-1 items-center gap-2.5 bg-panel px-3 py-2.5 sm:gap-3 sm:px-4">
          <Link
            href="/screener"
            aria-label="Back to the screener"
            title="Back to screener"
            className="grid size-9 shrink-0 place-items-center rounded-[9px] border border-white/15 text-white/80 transition-colors hover:border-accent/60 hover:bg-[#2b070c] hover:text-white"
          >
            <ArrowLeft size={16} weight="bold" />
          </Link>

          <Face
            sources={[
              market?.icon,
              token?.image,
              isPump ? `https://images.pump.fun/coin-image/${mint}?variant=86x86` : null,
            ]}
            className="size-11 rounded-[11px] ring-1 ring-white/10"
          />

          <div className="min-w-0 flex-1">
            {/* Primary identity row */}
            <div className="flex min-w-0 items-center gap-1.5">
              <div className="flex min-w-0 items-baseline gap-2">
                <h1
                  title={showName ? `${symbol} — ${name}` : primary}
                  className="max-w-[14ch] shrink-0 truncate font-display text-[20px] font-bold leading-none tracking-[-0.02em] text-bone sm:text-[22px]"
                >
                  <Quiet>{primary}</Quiet>
                </h1>
                {showName && (
                  <span className="min-w-0 truncate text-[13.5px] font-medium leading-none text-white/55">
                    {name}
                  </span>
                )}
              </div>

              {market?.verified && (
                <span title="Verified coin" className="shrink-0 text-bone">
                  <SealCheck size={16} weight="fill" aria-label="Verified" />
                </span>
              )}

              <div className="flex shrink-0 items-center gap-0.5">
                <CopyAddress mint={mint} />
                <Star mint={mint} name={symbol || name} size={14} className={ICON_BTN} />
              </div>
            </div>

            {/* Meta micro-row + compact social icon toolbar */}
            <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5">
              {metaItems.length > 0 && (
                <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[12px] leading-tight text-white/55">
                  {metaItems.map((item, idx) => (
                    <span key={item.key} className="inline-flex min-w-0 items-center gap-1.5">
                      {idx > 0 && (
                        <span aria-hidden className="text-white/25">
                          ·
                        </span>
                      )}
                      <span title={item.title} className={item.className}>
                        {item.content}
                      </span>
                    </span>
                  ))}
                </div>
              )}

              <div className="flex shrink-0 items-center gap-0.5">
                {site && <SocialLink href={site} icon={GlobeSimple} label="Website" />}
                {x && <SocialLink href={x} icon={XLogo} label="X" />}
                {telegram && <SocialLink href={telegram} icon={TelegramLogo} label="Telegram" />}
                {discord && <SocialLink href={discord} icon={DiscordLogo} label="Discord" />}
                {isPump && <SocialLink href={buyAt(mint)} icon={Pill} label="pump.fun" />}
                <SocialLink href={elsewhere("address", mint)} icon={Compass} label="Explorer" />
              </div>
            </div>
          </div>
        </div>

        {/* Right terminal KPI strip */}
        <dl className="grid grid-cols-2 gap-px border-t border-white/10 bg-white/10 tabular-nums @[540px]:grid-cols-4 @[820px]:grid-cols-[minmax(0,1.25fr)_repeat(6,minmax(0,1fr))] @[1120px]:flex @[1120px]:shrink-0 @[1120px]:border-l @[1120px]:border-t-0">
          <div className="col-span-2 flex flex-col justify-center bg-[#131315] px-3 py-2.5 @[820px]:col-span-1 @[1120px]:min-w-[110px] @[1120px]:px-3.5 @[1120px]:py-3">
            <dt className="whitespace-nowrap text-[11px] font-medium leading-none text-white/50">
              Market cap
            </dt>
            <dd className="mt-1 flex min-h-[22px] items-baseline whitespace-nowrap text-[20px] font-semibold leading-none tracking-[-0.02em] text-bone sm:text-[22px]">
              <Tick value={market?.cap}>
                <Quiet>{dollars(market?.cap)}</Quiet>
              </Tick>
            </dd>
          </div>

          <Kpi label="Price" className="@[1120px]:min-w-[94px]">
            <Tick value={market?.price}>
              <Price of={market?.price} />
            </Tick>
          </Kpi>

          <Kpi label="Liquidity" className="@[1120px]:min-w-[82px]">
            <Quiet>{dollars(liquidity)}</Quiet>
          </Kpi>

          <Kpi label="Supply" className="@[1120px]:min-w-[74px]">
            <Quiet>{amount(market?.supply)}</Quiet>
          </Kpi>

          <Kpi label="Global fees" className="@[1120px]:min-w-[92px]">
            <Quiet>{feesText}</Quiet>
          </Kpi>

          <div
            title={
              bestAth && athDrawdownPct !== null
                ? `ATH ${dollars(bestAth)} (${nearAth ? "within 2% of ATH" : `${percent(athDrawdownPct)} from ATH`})`
                : undefined
            }
            className="relative flex flex-col justify-center bg-[#131315] px-3 py-2.5 @[1120px]:min-w-[118px] @[1120px]:px-3.5 @[1120px]:py-3"
          >
            <dt className="whitespace-nowrap text-[11px] font-medium leading-none text-white/50">
              ATH
            </dt>
            <dd className="mt-1 flex min-h-[22px] items-baseline justify-between gap-1.5 whitespace-nowrap">
              <span className="text-[14px] font-semibold leading-none text-bone sm:text-[15px]">
                <Quiet>{dollars(bestAth)}</Quiet>
              </span>
              {athDropLabel && (
                <span
                  className={`text-[11px] font-semibold leading-none ${
                    nearAth ? "text-up" : "text-white/55"
                  }`}
                >
                  {athDropLabel}
                </span>
              )}
            </dd>
            {athRatio !== null && (
              <div
                aria-hidden
                className="pointer-events-none absolute inset-x-3 bottom-[4px] h-[2px] overflow-hidden bg-white/10 @[1120px]:inset-x-3.5 @[1120px]:bottom-[6px]"
              >
                <div
                  className="h-full bg-blood transition-[width] duration-300"
                  style={{ width: `${Math.max(athRatio * 100, 2)}%` }}
                />
              </div>
            )}
          </div>

          <Kpi label="24h" className="@[1120px]:min-w-[76px]">
            <Change of={change24h} />
          </Kpi>
        </dl>
      </div>

      {market?.copies && market.copies !== mint && (
        <p className="flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-blood/50 bg-blood/15 px-3.5 py-1.5 text-[14px] text-bone sm:px-4">
          <span>This coin seems to pretend to be another one.</span>
          <Link
            href={`/screener/${market.copies}`}
            className="group inline-flex min-h-8 items-center gap-1.5 font-semibold text-accent transition-colors hover:text-white"
          >
            See the other one
            <ArrowRight size={15} weight="bold" className="transition-transform group-hover:translate-x-1" />
          </Link>
        </p>
      )}
    </section>
  );
}

/** One hairline-divided terminal KPI cell. */
function Kpi({
  label,
  className = "",
  children,
}: {
  label: string;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <div
      className={`flex flex-col justify-center bg-[#131315] px-3 py-2.5 @[1120px]:px-3.5 @[1120px]:py-3 ${className}`}
    >
      <dt className="whitespace-nowrap text-[11px] font-medium leading-none text-white/50">{label}</dt>
      <dd className="mt-1 flex min-h-[22px] items-baseline whitespace-nowrap text-[14px] font-semibold leading-none text-bone sm:text-[15px]">
        {children}
      </dd>
    </div>
  );
}

/** Compact inline icon button that copies the mint address and flashes a crimson check. */
function CopyAddress({ mint }: { mint: string }) {
  const [copied, copy] = useCopy(mint);
  return (
    <button
      type="button"
      onClick={copy}
      aria-label={copied ? "Copied address" : `Copy the address ${mint}`}
      title={copied ? "Copied address" : `Copy CA (${short(mint, 4)})`}
      className={`${ICON_BTN} ${copied ? "bg-[#2b070c] !text-accent" : ""}`}
    >
      {copied ? <Check size={14} weight="bold" /> : <Copy size={14} weight="bold" />}
    </button>
  );
}

/** Compact icon-only external link button for socials, launchpad, and explorer. */
function SocialLink({
  href,
  icon: Glyph,
  label,
}: {
  href: string;
  icon: Icon;
  label: string;
}) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer nofollow"
      aria-label={label}
      title={label}
      className={ICON_BTN}
    >
      <Glyph size={14} weight="bold" />
    </a>
  );
}
