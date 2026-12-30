"use client";

import {
  ArrowLeft,
  ArrowRight,
  Check,
  Compass,
  Copy,
  CrownSimple,
  DiscordLogo,
  Flame,
  GlobeSimple,
  Graph,
  type Icon,
  Lock,
  MagnifyingGlass,
  Percent,
  SealCheck,
  ShareNetwork,
  ShieldCheck,
  TelegramLogo,
  Users,
  XLogo,
} from "@phosphor-icons/react";
import Link from "next/link";
import { elsewhere } from "@/lib/block";
import type { Picture } from "@/lib/forensics/judge";
import { LIMITS } from "@/lib/forensics/report";
import { usePicture } from "@/lib/forensics/use";
import { isGone, part, rest, verdict, wallets } from "@/lib/forensics/words";
import { plain, short } from "@/lib/format";
import type { Market } from "@/lib/market";
import { age, amount, dollars, percent } from "@/lib/money";
import type { SafetyReport } from "@/lib/more";
import type { Pools } from "@/lib/more-read";
import type { Token } from "@/lib/token";
import { launchpadPage } from "@/lib/venue-meta";
import {
  AvatarCornerBadge,
  avatarRingClass,
  MayhemMark,
  resolveVenueMeta,
  SolMark,
  UsdcMark,
  VenueMark,
} from "../icons/BrandIcons";
import { Face } from "../Picture";
import { Star } from "../screener/Star";
import { Change, many, Price, Quiet, safe, Tick, useCopy, useNow } from "./parts";
import type { Place } from "./pool";

const ICON_BTN =
  "grid size-6 shrink-0 place-items-center rounded-[6px] text-white/55 transition-colors hover:bg-[#2b070c] hover:text-white focus-visible:-outline-offset-2";

/** The columns of the figures on a wide head. The field of the fees is only there if somebody knows them. */
const WITH_FEES = "@[1040px]:grid-cols-[minmax(108px,1.2fr)_minmax(84px,1fr)_minmax(74px,0.9fr)_minmax(66px,0.82fr)_minmax(82px,0.95fr)_minmax(106px,1.2fr)_minmax(70px,0.85fr)] @[1220px]:grid-cols-[minmax(112px,1.2fr)_minmax(86px,1fr)_minmax(76px,0.9fr)_minmax(68px,0.82fr)_minmax(84px,0.95fr)_minmax(112px,1.2fr)_minmax(72px,0.85fr)_minmax(76px,0.88fr)]";
const WITHOUT_FEES = "@[1040px]:grid-cols-[minmax(108px,1.2fr)_minmax(84px,1fr)_minmax(74px,0.9fr)_minmax(66px,0.82fr)_minmax(106px,1.2fr)_minmax(70px,0.85fr)_minmax(82px,0.95fr)]";

function formatTax(pct: number): string {
  if (pct < 0.01) return "<0.01%";
  return `${Number(pct.toFixed(2))}%`;
}

/** What the wallets that belong together have, in a word and a number, or the risk while nobody knows that. */
function togetherOf(picture: Picture | null, score: number | null): { name: string; value: string | null; ink: string; good: boolean; says: string } {
  const ink = (share: number, [orange, red]: readonly [number, number]) => (share >= red ? "text-down" : share >= orange ? "text-accent" : isGone(share) ? "text-up" : "text-bone");
  const found = picture?.verdict;
  if (found) {
    const left = found.held + found.passed;
    return { name: `Bundled ${part(found.took)}`, value: `holds ${rest(left)}`, ink: ink(left, LIMITS.left), good: isGone(left), says: `${wallets(found.wallets)} bundled ${part(found.took)} at the launch and hold ${rest(left)} now. Open the bubble map` };
  }
  if (picture?.groups.length) {
    const held = picture.groups.reduce((sum, group) => sum + group.held, 0);
    return { name: "Linked hold", value: rest(held), ink: ink(held, LIMITS.linked), good: isGone(held), says: `${Object.values(verdict(picture, "SOL")).join(" ")} Open the bubble map` };
  }
  if (picture?.watched) return { name: "Bundled", value: "0%", ink: "text-up", good: true, says: "Nobody bundled the launch. Open the bubble map" };
  return { name: "Risk", value: score === null ? null : `${Math.round(score)}/100`, ink: score === null ? "text-white/35" : ink(score, [31, 61]), good: score !== null && score <= 30, says: "Open the bubble map" };
}

/** High-density Blood trading terminal header strip with identity, protocol marks, telemetry KPIs, and ATH drawdown. */
export function Head({
  mint,
  market,
  token,
  place,
  pools,
  ath,
  safety,
  onOpenClusters,
}: {
  mint: string;
  market: Market | null;
  token: Token | null;
  place: Place | null;
  pools?: Pools | null;
  ath?: number | null;
  safety?: SafetyReport | null;
  onOpenClusters?: () => void;
}) {
  const now = useNow();
  const name = plain(market?.name ?? token?.name ?? "", 60) || "-";
  const symbol = plain(market?.symbol ?? token?.symbol ?? "", 20);
  const primary = symbol || name;
  const showName = Boolean(
    symbol && name !== "-" && name.trim().toLowerCase() !== symbol.trim().toLowerCase(),
  );

  const site = safe(market?.links.site);
  const x = safe(market?.links.x);
  const telegram = safe(market?.links.telegram);
  const discord = safe(market?.links.discord);
  const home = launchpadPage(mint, market?.launchpad, market?.pool);

  const venueMeta = resolveVenueMeta(place?.dex, market?.launchpad, market?.bonded);
  const showNonSolQuote = Boolean(place?.symbol && place.symbol !== "SOL");
  const venueTitle = place?.symbol ? `${venueMeta.label} / ${place.symbol}` : venueMeta.label;

  const ageMs = market?.made != null ? now - market.made : null;
  const ageLabel = ageMs != null ? age(ageMs / 1000) : null;
  const isFreshAge = ageMs != null && ageMs < 86_400_000;

  const transferFeePct =
    safety?.transferFeePct != null &&
    Number.isFinite(safety.transferFeePct) &&
    safety.transferFeePct > 0
      ? safety.transferFeePct
      : null;

  const lpBurned = safety?.lockKind === "burned";
  const lpProtected =
    lpBurned || safety?.lockKind === "curve" || (safety?.locked != null && safety.locked >= 90);
  const lpTooltip = lpBurned
    ? "Liquidity burned"
    : safety?.lockKind === "curve"
      ? "Liquidity held by bonding curve"
      : safety?.locked != null
        ? `${Math.round(safety.locked)}% liquidity locked/burned`
        : undefined;

  const hasMeta = Boolean(ageLabel || market?.holders != null || showNonSolQuote || lpProtected);

  const liquidity = pools?.liquidity ?? market?.liquidity ?? null;
  const hasFees = market?.fees != null && Number.isFinite(market.fees);
  const feesValue = hasFees ? amount(market.fees) : null;
  const change24h = market?.stats["24h"].change;

  const athCap = ath != null && Number.isFinite(ath) && ath > 0 ? ath : 0;
  const liveCap =
    market?.cap != null && Number.isFinite(market.cap) && market.cap > 0 ? market.cap : 0;
  const bestAth = market?.elsewhere === undefined ? Math.max(athCap, liveCap) || null : null;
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

  const together = togetherOf(usePicture(mint).picture, safety?.score ?? null);

  return (
    <section
      aria-label={name}
      className="@container overflow-hidden bg-panel max-xl:card xl:rounded-none xl:border-0 xl:border-b xl:border-white/10"
    >
      <div className="flex flex-col @[1040px]:flex-row @[1040px]:items-stretch">
        {/* Left identity cluster */}
        <div className="flex min-w-0 items-center gap-2.5 bg-panel px-3 py-1.5 @[1040px]:max-w-[390px] @[1040px]:shrink-0 xl:max-w-[430px] xl:py-[5px]">
          <Link
            href="/screener"
            aria-label="Back to the screener"
            title="Back to screener"
            className="grid size-8 shrink-0 place-items-center rounded-[8px] border border-white/15 text-white/80 transition-colors hover:border-accent/60 hover:bg-[#2b070c] hover:text-white"
          >
            <ArrowLeft size={15} weight="bold" />
          </Link>

          <div className="relative shrink-0">
            <Face mint={mint} className={`size-10 rounded-[9px] ${avatarRingClass(venueMeta)}`} />
            <AvatarCornerBadge
              venue={place?.dex}
              launchpad={market?.launchpad}
              bonded={market?.bonded}
              size={17}
            />
          </div>

          <div className="min-w-0 flex-1">
            {/* Row 1: Primary identity + inline actions + bare tax/mayhem */}
            <div className="flex h-[20px] min-w-0 items-center gap-1.5">
              <div className="flex min-w-0 items-baseline gap-1.5">
                <h1
                  title={showName ? `$${symbol.replace(/^\$/, "")}, ${name}` : primary}
                  className="max-w-[11ch] shrink-0 truncate font-display text-[18px] font-bold leading-none tracking-[-0.02em] text-bone sm:max-w-[14ch] sm:text-[19px]"
                >
                  <Quiet>{primary}</Quiet>
                </h1>
                {showName && (
                  <span className="min-w-0 truncate text-[12.5px] font-medium leading-none text-white/55">
                    {name}
                  </span>
                )}
              </div>

              {market?.verified && (
                <span title="Verified coin" className="shrink-0 text-bone">
                  <SealCheck size={14} weight="fill" aria-label="Verified" />
                </span>
              )}

              <div className="flex shrink-0 items-center gap-0.5">
                <CopyAddress mint={mint} />
                <ShareLink mint={mint} />
                <Star
                  mint={mint}
                  name={symbol || name}
                  size={13}
                  className={`${ICON_BTN} -my-0.5`}
                />
              </div>

              {transferFeePct !== null && (
                <span
                  title="Token transfer fee applied on buys, sells, and transfers"
                  className="inline-flex shrink-0 items-center gap-0.5 text-[12px] font-semibold leading-none tabular-nums text-[#f59e0b]"
                >
                  <Percent size={11} weight="bold" aria-hidden />
                  {formatTax(transferFeePct)}
                </span>
              )}

              {market?.mayhem && (
                <span
                  title="Launched in pump.fun Mayhem Mode"
                  aria-label="Launched in pump.fun Mayhem Mode"
                  className="inline-flex shrink-0 items-center"
                >
                  <MayhemMark size={16} />
                </span>
              )}
            </div>

            {/* Row 2: Visual-first telemetry micro-row + research/social icons */}
            <div className="mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 @[640px]:h-[20px] @[640px]:flex-nowrap">
              {hasMeta && (
                <div className="flex min-w-0 items-center gap-x-2 text-[12px] leading-none text-white/65">
                  {ageLabel && (
                    <span
                      title={`Created ${ageLabel} ago`}
                      className={`shrink-0 tabular-nums ${
                        isFreshAge ? "font-medium text-up" : "text-white/75"
                      }`}
                    >
                      {ageLabel}
                    </span>
                  )}

                  {market?.holders != null && (
                    <span
                      title={`${many(market.holders)} ${market.holders === 1 ? "holder" : "holders"}`}
                      className="inline-flex shrink-0 items-center gap-1 tabular-nums text-white/75"
                    >
                      <Users size={12} weight="bold" aria-hidden className="text-white/45" />
                      <span>{many(market.holders)}</span>
                    </span>
                  )}

                  {showNonSolQuote && place?.symbol && (
                    <span
                      title={venueTitle}
                      className="inline-flex shrink-0 items-center gap-0.5 text-[12px] font-medium text-white/55"
                    >
                      <span>/</span>
                      {place.symbol === "USDC" && <UsdcMark size={11} className="shrink-0" />}
                      <span>{place.symbol}</span>
                    </span>
                  )}

                  {lpProtected && (
                    <span
                      title={lpTooltip}
                      aria-label={lpTooltip}
                      className="inline-flex shrink-0 items-center text-up/90"
                    >
                      {lpBurned ? (
                        <Flame size={12} weight="fill" aria-hidden />
                      ) : (
                        <Lock size={12} weight="bold" aria-hidden />
                      )}
                    </span>
                  )}
                </div>
              )}

              {hasMeta && <span aria-hidden className="hidden h-3 w-px shrink-0 bg-white/10 @[640px]:block" />}

              <div className="flex shrink-0 items-center gap-0.5">
                {site && <SocialLink href={site} icon={GlobeSimple} label="Website" />}
                {x && <SocialLink href={x} icon={XLogo} label="X" />}
                {telegram && <SocialLink href={telegram} icon={TelegramLogo} label="Telegram" />}
                {discord && <SocialLink href={discord} icon={DiscordLogo} label="Discord" />}
                {home && (
                  <a
                    href={home}
                    target="_blank"
                    rel="noreferrer nofollow"
                    aria-label={venueTitle}
                    title={venueTitle}
                    className={`${ICON_BTN} -my-0.5`}
                  >
                    <VenueMark
                      venue={place?.dex}
                      launchpad={market?.launchpad}
                      bonded={market?.bonded}
                      size={14}
                    />
                  </a>
                )}
                <SocialLink
                  href={`https://x.com/search?q=${encodeURIComponent(mint)}`}
                  icon={MagnifyingGlass}
                  label="Search CA on X"
                />
                <SocialLink href={elsewhere("address", mint)} icon={Compass} label="Blood Explorer" />
              </div>
            </div>
          </div>
        </div>

        {/* Right terminal KPI strip */}
        <dl className={`grid grid-cols-2 gap-px border-t border-white/10 bg-white/10 tabular-nums @[540px]:grid-cols-4 @[820px]:grid-cols-[minmax(0,1.25fr)_repeat(6,minmax(0,1fr))] @[1040px]:flex-1 @[1040px]:border-t-0 @[1040px]:border-l @[1040px]:border-white/10 ${feesValue ? WITH_FEES : WITHOUT_FEES}`}>
          <div className="col-span-2 flex flex-col justify-center bg-[#101012] px-2.5 py-1.5 @[820px]:col-span-1 xl:px-3">
            <dt className="flex h-[14px] items-center whitespace-nowrap text-[12px] font-medium leading-none text-white/50">
              Market cap
            </dt>
            <dd className="mt-1 flex h-[20px] items-center whitespace-nowrap text-[19px] font-bold leading-none tracking-[-0.025em] text-bone sm:text-[21px]">
              <Tick value={market?.cap}>
                <Quiet>{dollars(market?.cap)}</Quiet>
              </Tick>
            </dd>
          </div>

          <Kpi label="Price">
            <Tick value={market?.price}>
              <Price of={market?.price} />
            </Tick>
          </Kpi>

          <Kpi label="Liquidity">
            <Quiet>{dollars(liquidity)}</Quiet>
          </Kpi>

          <Kpi label="Supply">
            <Quiet>{amount(market?.supply)}</Quiet>
          </Kpi>

          {feesValue && (
            <Kpi label="Global fees" title={`Its traders have paid ${feesValue} SOL in fees and tips`}>
              <span className="inline-flex items-center gap-1">
                <SolMark size={12} className="shrink-0" />
                <span>{feesValue}</span>
              </span>
            </Kpi>
          )}

          <div
            title={
              bestAth && athDrawdownPct !== null
                ? `ATH ${dollars(bestAth)} (${nearAth ? "within 2% of ATH" : `${percent(athDrawdownPct)} from ATH`})`
                : undefined
            }
            className={`relative order-last flex flex-col justify-center bg-[#101012] px-2.5 pt-1.5 pb-3 @[540px]:order-none @[540px]:col-span-1 @[540px]:py-1.5 xl:px-3 ${feesValue ? "col-span-2" : ""}`}
          >
            <dt className="flex h-[14px] items-center gap-1 whitespace-nowrap text-[12px] font-medium leading-none text-white/50">
              <CrownSimple size={11} weight="fill" aria-hidden className="shrink-0 text-[#d4a843]" />
              <span>ATH</span>
            </dt>
            <dd className="mt-1 flex h-[20px] items-center justify-between gap-1.5 whitespace-nowrap">
              <span className="text-[13.5px] font-semibold leading-none text-bone">
                <Quiet>{dollars(bestAth)}</Quiet>
              </span>
              {athDropLabel && (
                <span
                  className={`text-[12px] font-semibold leading-none ${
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
                className="pointer-events-none absolute inset-x-2.5 bottom-[5px] h-[2px] overflow-hidden bg-white/10 @[540px]:bottom-[3px] xl:inset-x-3"
              >
                <div
                  className="h-full bg-blood transition-[width] duration-300"
                  style={{ width: `${Math.max(athRatio * 100, 2)}%` }}
                />
              </div>
            )}
          </div>

          <Kpi label="24h">
            <Change of={change24h} />
          </Kpi>

          <div className={`flex bg-[#101012] ${feesValue ? "@[540px]:hidden @[1220px]:flex" : ""}`}>
            <button
              type="button"
              onClick={onOpenClusters}
              title={together.says}
              aria-label={together.says}
              className="flex size-full flex-col justify-center px-2.5 py-1.5 text-left transition-colors hover:bg-white/[0.04] focus-visible:-outline-offset-2 xl:px-3"
            >
              <span className="flex h-[14px] items-center whitespace-nowrap text-[12px] font-medium leading-none text-white/50">
                {together.name}
              </span>
              <span
                className={`mt-1 flex h-[20px] items-center gap-1 whitespace-nowrap text-[13.5px] font-semibold leading-none ${together.ink}`}
              >
                {together.value === null ? (
                  <Quiet>-</Quiet>
                ) : (
                  <>
                    {together.good ? (
                      <ShieldCheck size={12} weight="fill" aria-hidden className="shrink-0" />
                    ) : (
                      <Graph size={12} weight="bold" aria-hidden className="shrink-0" />
                    )}
                    <span>{together.value}</span>
                  </>
                )}
              </span>
            </button>
          </div>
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
            <ArrowRight
              size={14}
              weight="bold"
              className="transition-transform group-hover:translate-x-1"
            />
          </Link>
        </p>
      )}
    </section>
  );
}

/** One hairline-divided terminal KPI cell. */
function Kpi({
  label,
  title,
  className = "",
  children,
}: {
  label: string;
  title?: string;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <div
      title={title}
      className={`flex flex-col justify-center bg-[#101012] px-2.5 py-1.5 xl:px-3 ${className}`}
    >
      <dt className="flex h-[14px] items-center whitespace-nowrap text-[12px] font-medium leading-none text-white/50">
        {label}
      </dt>
      <dd className="mt-1 flex h-[20px] items-center whitespace-nowrap text-[13.5px] font-semibold leading-none text-bone">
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

/** Compact inline icon button that copies the shareable coin link and flashes a crimson check. */
function ShareLink({ mint }: { mint: string }) {
  const url =
    typeof window !== "undefined"
      ? `${window.location.origin}/screener/${mint}`
      : `/screener/${mint}`;
  const [copied, copy] = useCopy(url);
  return (
    <button
      type="button"
      onClick={copy}
      aria-label={copied ? "Copied coin link" : "Share coin link"}
      title={copied ? "Copied coin link" : "Share coin link"}
      className={`${ICON_BTN} -my-0.5 ${copied ? "bg-[#2b070c] !text-accent" : ""}`}
    >
      {copied ? <Check size={13} weight="bold" /> : <ShareNetwork size={13} weight="bold" />}
    </button>
  );
}

/** Compact icon-only external link button for socials, research, and explorer. */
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
