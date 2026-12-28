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
  "grid size-6 shrink-0 place-items-center rounded-[6px] text-white/55 transition-colors hover:bg-[#2b070c] hover:text-white focus-visible:-outline-offset-2";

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
      className: "truncate max-w-[160px]",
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
    <section
      aria-label={name}
      className="@container overflow-hidden bg-panel max-xl:card xl:rounded-none xl:border-0 xl:border-b xl:border-white/10"
    >
      <div className="flex flex-col @[1040px]:flex-row @[1040px]:items-stretch">
        {/* Left identity cluster */}
        <div className="flex min-w-0 flex-1 items-center gap-2.5 bg-panel px-3 py-1.5 xl:py-[5px]">
          <Link
            href="/screener"
            aria-label="Back to the screener"
            title="Back to screener"
            className="grid size-8 shrink-0 place-items-center rounded-[8px] border border-white/15 text-white/80 transition-colors hover:border-accent/60 hover:bg-[#2b070c] hover:text-white"
          >
            <ArrowLeft size={15} weight="bold" />
          </Link>

          <Face
            sources={[
              market?.icon,
              token?.image,
              isPump ? `https://images.pump.fun/coin-image/${mint}?variant=86x86` : null,
            ]}
            className="size-9 rounded-[9px] ring-1 ring-white/10"
          />

          <div className="min-w-0 flex-1">
            {/* Primary identity row */}
            <div className="flex h-[20px] min-w-0 items-center gap-1.5">
              <div className="flex min-w-0 items-baseline gap-1.5">
                <h1
                  title={showName ? `${symbol} — ${name}` : primary}
                  className="max-w-[14ch] shrink-0 truncate font-display text-[19px] font-bold leading-none tracking-[-0.02em] text-bone sm:text-[20px]"
                >
                  <Quiet>{primary}</Quiet>
                </h1>
                {showName && (
                  <span className="min-w-0 truncate text-[13px] font-medium leading-none text-white/55">
                    {name}
                  </span>
                )}
              </div>

              {market?.verified && (
                <span title="Verified coin" className="shrink-0 text-bone">
                  <SealCheck size={15} weight="fill" aria-label="Verified" />
                </span>
              )}

              <div className="flex shrink-0 items-center gap-0.5">
                <CopyAddress mint={mint} />
                <Star mint={mint} name={symbol || name} size={13} className={`${ICON_BTN} -my-0.5`} />
              </div>
            </div>

            {/* Meta micro-row + compact social icon toolbar */}
            <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 @[640px]:h-[20px] @[640px]:flex-nowrap">
              {metaItems.length > 0 && (
                <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11.5px] leading-none text-white/55 @[640px]:flex-nowrap @[640px]:overflow-hidden">
                  {metaItems.map((item, idx) => (
                    <span
                      key={item.key}
                      className={`inline-flex items-center gap-1.5 whitespace-nowrap ${
                        item.key === "venue" ? "min-w-0" : "shrink-0"
                      }`}
                    >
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
        <dl className="grid grid-cols-2 gap-px border-t border-white/10 bg-white/10 tabular-nums @[540px]:grid-cols-4 @[820px]:grid-cols-[minmax(0,1.25fr)_repeat(6,minmax(0,1fr))] @[1040px]:flex @[1040px]:shrink-0 @[1040px]:border-t-0">
          <div className="col-span-2 flex flex-col justify-center bg-[#101012] px-2.5 py-1.5 @[820px]:col-span-1 @[1040px]:min-w-[98px] xl:min-w-[106px] xl:px-3">
            <dt className="whitespace-nowrap text-[10.5px] font-medium leading-none text-white/50">
              Market cap
            </dt>
            <dd className="mt-1 flex min-h-[20px] items-baseline whitespace-nowrap text-[18px] font-semibold leading-none tracking-[-0.02em] text-bone sm:text-[20px]">
              <Tick value={market?.cap}>
                <Quiet>{dollars(market?.cap)}</Quiet>
              </Tick>
            </dd>
          </div>

          <Kpi label="Price" className="@[1040px]:min-w-[82px] xl:min-w-[88px]">
            <Tick value={market?.price}>
              <Price of={market?.price} />
            </Tick>
          </Kpi>

          <Kpi label="Liquidity" className="@[1040px]:min-w-[74px] xl:min-w-[78px]">
            <Quiet>{dollars(liquidity)}</Quiet>
          </Kpi>

          <Kpi label="Supply" className="@[1040px]:min-w-[64px] xl:min-w-[68px]">
            <Quiet>{amount(market?.supply)}</Quiet>
          </Kpi>

          <Kpi label="Global fees" className="@[1040px]:min-w-[82px] xl:min-w-[86px]">
            <Quiet>{feesText}</Quiet>
          </Kpi>

          <div
            title={
              bestAth && athDrawdownPct !== null
                ? `ATH ${dollars(bestAth)} (${nearAth ? "within 2% of ATH" : `${percent(athDrawdownPct)} from ATH`})`
                : undefined
            }
            className="relative flex flex-col justify-center bg-[#101012] px-2.5 pt-1.5 pb-2.5 @[1040px]:min-w-[104px] @[1040px]:py-1.5 xl:min-w-[112px] xl:px-3"
          >
            <dt className="whitespace-nowrap text-[10.5px] font-medium leading-none text-white/50">
              ATH
            </dt>
            <dd className="mt-1 flex min-h-[20px] items-baseline justify-between gap-1.5 whitespace-nowrap">
              <span className="text-[13.5px] font-semibold leading-none text-bone">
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
                className="pointer-events-none absolute inset-x-2.5 bottom-[3px] h-[2px] overflow-hidden bg-white/10 xl:inset-x-3"
              >
                <div
                  className="h-full bg-blood transition-[width] duration-300"
                  style={{ width: `${Math.max(athRatio * 100, 2)}%` }}
                />
              </div>
            )}
          </div>

          <Kpi label="24h" className="@[1040px]:min-w-[66px] xl:min-w-[72px]">
            <Change of={change24h} />
          </Kpi>
        </dl>
      </div>

      {market?.copies && market.copies !== mint && (
        <p className="flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-blood/50 bg-blood/15 px-3 py-1 text-[13px] text-bone">
          <span>This coin seems to pretend to be another one.</span>
          <Link
            href={`/screener/${market.copies}`}
            className="group inline-flex min-h-7 items-center gap-1.5 font-semibold text-accent transition-colors hover:text-white"
          >
            See the other one
            <ArrowRight size={14} weight="bold" className="transition-transform group-hover:translate-x-1" />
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
      className={`flex flex-col justify-center bg-[#101012] px-2.5 py-1.5 xl:px-3 ${className}`}
    >
      <dt className="whitespace-nowrap text-[10.5px] font-medium leading-none text-white/50">{label}</dt>
      <dd className="mt-1 flex min-h-[20px] items-baseline whitespace-nowrap text-[13.5px] font-semibold leading-none text-bone">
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
      className={`${ICON_BTN} -my-0.5 ${copied ? "bg-[#2b070c] !text-accent" : ""}`}
    >
      {copied ? <Check size={13} weight="bold" /> : <Copy size={13} weight="bold" />}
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
      className={`${ICON_BTN} -my-0.5`}
    >
      <Glyph size={13} weight="bold" />
    </a>
  );
}
