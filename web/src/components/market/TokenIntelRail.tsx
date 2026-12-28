"use client";

import {
  ArrowUpRight,
  CaretRight,
  CheckCircle,
  Code,
  Crosshair,
  DiscordLogo,
  EyeSlash,
  GlobeSimple,
  Graph,
  Stack,
  TelegramLogo,
  UsersThree,
  WarningCircle,
  XLogo,
} from "@phosphor-icons/react";
import { useEffect, useRef, useState } from "react";
import { elsewhere } from "@/lib/block";
import type { ForensicsCluster } from "@/lib/forensics-read";
import type { Market } from "@/lib/market";
import { age, percent } from "@/lib/money";
import { type SafetyReport, useAbout, useBanner } from "@/lib/more";
import { mix } from "@/lib/pixels";
import { usePixels } from "@/lib/use-pixels";
import { resolveVenueMeta, VenueMark } from "../icons/BrandIcons";
import { ClusterMap, EMPTY_FORENSICS } from "./ClusterMap";
import { SplitHandle } from "./SplitHandle";
import { AddressRow, Quiet, safe, useNow } from "./parts";
import type { Place } from "./pool";
import {
  buildCleanSummary,
  buildCriticalFindings,
  type CriticalFinding,
  formatClusterTitle,
  formatClusterTooltip,
  formatCreatorFunderSub,
  formatCreatorFunderTitle,
  getDetectiveMetrics,
  hasClusterKind,
  isCoveredRisk,
  isSevereCluster,
  shareText,
} from "./Safety";

type RailTab = "intel" | "info";

/** Formatted creation date: hour for this year, year for older launches. */
function day(at: number, now: number): string {
  const [then, today] = [new Date(at), new Date(now)];
  const more: Intl.DateTimeFormatOptions =
    then.getFullYear() === today.getFullYear()
      ? { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }
      : { year: "numeric" };
  return then.toLocaleString("en-US", { month: "short", day: "numeric", ...more });
}

const part = (n: number | null | undefined) =>
  n === 0 ? "0%" : n != null && n < 0.01 ? "<0.01%" : percent(n, false);

function holderTone(
  value: number | null,
  { warn, bad, goodAt }: { warn: number; bad: number; goodAt: number },
): string {
  if (value === null || !Number.isFinite(value)) return "text-white/35";
  if (value >= bad) return "text-down";
  if (value >= warn) return "text-accent";
  if (value <= goodAt) return "text-up";
  return "text-white";
}

type DisplayFinding =
  | { kind: "alert"; key: string; severity: "bad" | "warn"; label: string; says?: string }
  | { kind: "cluster"; key: string; cluster: ForensicsCluster };

/** Unified Blood right-rail panel combining holder forensics, mini cluster map, risk/curve footer, and coin links. */
export function TokenIntelRail({
  mint,
  market,
  place,
  safety,
  symbol,
  onOpenClusters,
  bubbleHeight = 122,
  onBubbleDragStart,
  onBubbleDrag,
  onBubbleDragEnd,
  onBubbleStep,
  onBubbleReset,
}: {
  mint: string;
  market: Market | null;
  place: Place | null;
  safety: SafetyReport | null;
  symbol: string;
  onOpenClusters: () => void;
  bubbleHeight?: number;
  onBubbleDragStart?: () => void;
  onBubbleDrag?: (deltaY: number) => void;
  onBubbleDragEnd?: () => void;
  onBubbleStep?: (deltaY: number) => void;
  onBubbleReset?: () => void;
}) {
  const [tab, setTab] = useState<RailTab>("intel");
  const now = useNow();

  useEffect(() => {
    setTab("intel");
  }, [mint]);

  const forensics = safety?.forensics ?? null;
  const score = safety?.score ?? null;
  const locked = safety?.locked ?? null;
  const lockKind = safety?.lockKind ?? null;
  const curve =
    (market?.launchpad != null && market.bonded === null && market.curve !== null) ||
    lockKind === "curve";
  const permanentDelegate = safety?.permanentDelegate === true;
  const transferHook = safety?.transferHook === true;
  const transferFeePct =
    safety?.transferFeePct != null && safety.transferFeePct > 0 ? safety.transferFeePct : null;

  const detective = getDetectiveMetrics(forensics);

  // Row 1: Core holder distribution metrics.
  const top10 = market?.top ?? safety?.top10Pct ?? null;
  const dev = market?.dev ?? safety?.devPct ?? null;
  const snipers = market?.snipers ?? safety?.snipersPct ?? null;

  const top10Tone = holderTone(top10, { warn: 35, bad: 55, goodAt: 20 });
  const devTone = holderTone(dev, { warn: 5, bad: 15, goodAt: 0 });
  const devFunderSub = formatCreatorFunderSub(detective.creatorFunder);
  const devTitle = formatCreatorFunderTitle(detective.creatorFunder);
  const snipersTone = holderTone(snipers, { warn: 10, bad: 25, goodAt: 0 });

  // Row 2: On-chain forensics metrics.
  const block0Count = forensics ? forensics.block0Bundlers.count : null;
  const delayedCount = forensics ? forensics.delayedBundlers.count : null;
  const syncCount = forensics ? detective.syncCount : null;
  const syncPct = forensics ? detective.syncPct : null;
  const bundlersPct = forensics
    ? Math.min(100, Math.max(forensics.block0Bundlers.pct + forensics.delayedBundlers.pct, detective.syncPct))
    : null;
  const bundlersSub = !forensics
    ? "-"
    : syncCount! > 0
      ? block0Count! > 0
        ? `${block0Count} b0 · ${syncCount} syn`
        : delayedCount! > 0
          ? `${delayedCount}d · ${syncCount} syn`
          : `${syncCount} syn`
      : block0Count! > 0
        ? `${block0Count} b0${delayedCount! > 0 ? ` · ${delayedCount}d` : ""}`
        : delayedCount! > 0
          ? `${delayedCount}w`
          : "0w";
  const bundlersTone = holderTone(bundlersPct, { warn: 4, bad: 10, goodAt: 0 });
  const bundlersTitle = forensics
    ? [
        `Block-0: ${block0Count} (${shareText(forensics.block0Bundlers.pct)})`,
        `Delayed: ${delayedCount} (${shareText(forensics.delayedBundlers.pct)})`,
        detective.hasSyncBucket || detective.syncCount > 0
          ? `Sync waves: ${syncCount} (${shareText(syncPct)})`
          : null,
      ]
        .filter(Boolean)
        .join(" · ")
    : "Block-0, delayed, and same-slot sync wave buyers";

  const clusteredPct = forensics ? forensics.clusteredPct : null;
  const clusterCount = forensics ? forensics.clusters.length : null;
  const multiHopCount = detective.multiHopCount;
  const multiHopPct = detective.multiHopPct;
  const clustersSub = !forensics
    ? "-"
    : `${clusterCount} grp${multiHopCount > 0 ? ` · ${multiHopCount} 2h` : ""}`;
  const clustersTone = holderTone(clusteredPct, { warn: 6, bad: 15, goodAt: 0 });
  const clustersTitle = forensics
    ? [
        `${clusterCount} linked wallet ${clusterCount === 1 ? "group" : "groups"} holding ${shareText(clusteredPct)}`,
        detective.cabalPct !== null ? `Cabal control: ${shareText(detective.cabalPct)}` : null,
        detective.hasMultiHopBucket || multiHopCount > 0
          ? `2-hop trees: ${
              detective.hop2ClusterCount > 0
                ? `${detective.hop2ClusterCount} (${multiHopCount}w, ${shareText(multiHopPct)})`
                : `${multiHopCount} (${shareText(multiHopPct)})`
            }`
          : null,
      ]
        .filter(Boolean)
        .join(" · ")
    : "Linked holder clusters, cabal control, and 2-hop sybil trees";

  const hiddenPct = forensics ? forensics.hiddenSplits.pct : null;
  const hiddenCount = forensics ? forensics.hiddenSplits.count : null;
  const bridgePct = forensics ? forensics.bridgeFunded.pct : null;
  const bridgeCount = forensics ? forensics.bridgeFunded.count : null;
  const freshPct = forensics ? forensics.freshWallets.pct : null;
  const freshCount = forensics ? forensics.freshWallets.count : null;
  const mixerCount = detective.mixerCount;
  const mixerPct = detective.mixerPct;
  const hiddenFreshPct =
    hiddenPct !== null && bridgePct !== null && freshPct !== null
      ? Math.max(multiHopPct, mixerPct, bridgePct, hiddenPct, freshPct)
      : null;

  let hiddenFreshSub = "-";
  if (forensics) {
    if (multiHopCount > 0) {
      hiddenFreshSub = `${multiHopCount} 2-hop`;
    } else if (mixerCount > 0) {
      hiddenFreshSub = `${mixerCount} mixer`;
    } else if (bridgeCount! > 0) {
      hiddenFreshSub = `${bridgeCount} bridge`;
    } else if (hiddenCount! > 0) {
      hiddenFreshSub = `${hiddenCount} split`;
    } else {
      hiddenFreshSub = `${freshCount} fresh`;
    }
  }
  const hiddenFreshTone =
    hiddenPct === null || bridgePct === null || freshPct === null
      ? "text-white/35"
      : multiHopPct >= 6 || mixerPct >= 4 || hiddenPct >= 8 || bridgePct >= 10 || freshPct >= 20
        ? "text-down"
        : multiHopPct > 0 || mixerPct > 0 || hiddenPct >= 2 || bridgePct >= 4 || freshPct >= 10
          ? "text-accent"
          : multiHopPct === 0 && mixerPct === 0 && hiddenPct === 0 && bridgePct === 0 && freshPct === 0
            ? "text-up"
            : "text-white";
  const hiddenFreshTitle = forensics
    ? [
        detective.hasMultiHopBucket || multiHopCount > 0
          ? `2-hop trees: ${multiHopCount} (${shareText(multiHopPct)})`
          : null,
        mixerCount > 0 ? `Mixer-funded: ${mixerCount} (${shareText(mixerPct)})` : null,
        `Bridge: ${bridgeCount} (${shareText(bridgePct)})`,
        `Hidden splits: ${hiddenCount} (${shareText(hiddenPct)})`,
        `Fresh <24h: ${freshCount} (${shareText(freshPct)})`,
      ]
        .filter(Boolean)
        .join(" · ")
    : "2-hop sybil trees, mixer/bridge funding, hidden splits, and fresh wallets";

  // Critical findings first, then top 1-2 clusters, then non-duplicate extra risks — capped at 3 rows total.
  const criticalFindings: CriticalFinding[] = buildCriticalFindings({
    mint,
    market,
    safety,
    curve,
    compact: true,
  });

  const topClusters = forensics
    ? [...forensics.clusters]
        .sort((a, b) => b.totalPct - a.totalPct || b.count - a.count || a.id - b.id)
        .slice(0, 2)
    : [];

  const extraRisks = (safety?.risks ?? []).filter(
    (risk, index, all) =>
      all.findIndex((other) => other.name.toLowerCase() === risk.name.toLowerCase()) === index &&
      !isCoveredRisk(risk, {
        liquidity: curve || locked !== null,
        permanentDelegate,
        transferHook,
        transferFee: transferFeePct !== null,
        hasClusters: topClusters.length > 0,
        hasBundleCluster: hasClusterKind(topClusters, "bundle"),
        hasTransferCluster: hasClusterKind(topClusters, "transfer"),
        hasHop2Cluster: hasClusterKind(topClusters, "hop2"),
        hasBridgeCluster: hasClusterKind(topClusters, "bridge"),
        hasSyncCluster: hasClusterKind(topClusters, "sync"),
        hasCreatorFunder:
          detective.creatorFunder?.kind === "mixer" ||
          detective.creatorFunder?.kind === "bridge",
      }),
  );

  const displayedFindings: DisplayFinding[] = [];
  for (const item of criticalFindings) {
    if (displayedFindings.length >= 3) break;
    displayedFindings.push({
      kind: "alert",
      key: item.key,
      severity: item.severity,
      label: item.label,
      says: item.says,
    });
  }
  for (const cluster of topClusters) {
    if (displayedFindings.length >= 3) break;
    displayedFindings.push({
      kind: "cluster",
      key: `cluster-${cluster.id}`,
      cluster,
    });
  }
  for (const risk of extraRisks) {
    if (displayedFindings.length >= 3) break;
    displayedFindings.push({
      kind: "alert",
      key: `risk-${risk.name}`,
      severity: risk.bad ? "bad" : "warn",
      label: risk.name,
      says: risk.says,
    });
  }

  const cleanSummary = buildCleanSummary({ market, safety, curve });

  // Curve progress & graduation state for the Blood pixel glass tube.
  const curveShare =
    market?.curve == null ? null : Math.min(Math.max(market.curve / 100, 0), 1);
  const bonded = market?.bonded ?? null;
  const took = bonded && market?.made ? age((bonded - market.made) / 1000) : null;
  const tubeShare = bonded ? 1 : (curveShare ?? 0);
  const tubeBare = bonded === null && curveShare === null;
  const curveVenue = resolveVenueMeta(place?.dex, market?.launchpad, market?.bonded);

  return (
    <section
      aria-label="Token intel and links"
      className="max-xl:card flex min-h-0 flex-1 flex-col overflow-hidden bg-panel"
    >
      {/* Top sub-tab header bar */}
      <header className="flex h-[34px] shrink-0 items-center justify-between gap-2 border-b border-white/10 px-2.5">
        <div role="tablist" aria-label="Token panel views" className="flex h-full items-center gap-3">
          <button
            type="button"
            role="tab"
            aria-selected={tab === "intel"}
            onClick={() => setTab("intel")}
            className={`relative flex h-full items-center text-[12.5px] font-semibold transition-colors ${
              tab === "intel" ? "text-white" : "text-white/65 hover:text-white/90"
            }`}
          >
            Token intel
            {tab === "intel" && (
              <span aria-hidden className="absolute inset-x-0 bottom-0 h-[2px] bg-blood" />
            )}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "info"}
            onClick={() => setTab("info")}
            className={`relative flex h-full items-center text-[12.5px] font-semibold transition-colors ${
              tab === "info" ? "text-white" : "text-white/65 hover:text-white/90"
            }`}
          >
            Info &amp; links
            {tab === "info" && (
              <span aria-hidden className="absolute inset-x-0 bottom-0 h-[2px] bg-blood" />
            )}
          </button>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <a
            href={elsewhere("address", mint)}
            target="_blank"
            rel="noreferrer nofollow"
            className="inline-flex items-center gap-0.5 whitespace-nowrap text-[11.5px] text-white/65 transition-colors hover:text-white"
          >
            On-chain <ArrowUpRight size={12} weight="bold" />
          </a>
        </div>
      </header>

      {/* Scroll-safe tab body inside single-viewport right rail */}
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto [scrollbar-width:thin]">
        {tab === "intel" ? (
          <div className="flex min-h-full flex-col">
            {/* 3x2 hairline holders & forensics matrix */}
            <dl className="grid grid-cols-3 gap-px bg-white/10">
              <MatrixCell
                label="Top 10"
                icon={<UsersThree size={12} weight="bold" aria-hidden className="shrink-0 text-[#9c9ca6]" />}
                value={shareText(top10)}
                tone={top10Tone}
                title="Share held by the ten largest non-pool wallets"
              />
              <MatrixCell
                label="Dev H."
                icon={<Code size={12} weight="bold" aria-hidden className="shrink-0 text-[#9c9ca6]" />}
                value={shareText(dev)}
                sub={devFunderSub?.text}
                subTone={devFunderSub?.tone}
                tone={devTone}
                title={devTitle}
              />
              <MatrixCell
                label="Snipers"
                icon={<Crosshair size={12} weight="bold" aria-hidden className="shrink-0 text-[#9c9ca6]" />}
                value={shareText(snipers)}
                tone={snipersTone}
                title="Wallets that bought in the opening launch window"
              />
              <MatrixCell
                label="Bundlers"
                icon={<Stack size={12} weight="bold" aria-hidden className="shrink-0 text-[#9c9ca6]" />}
                value={shareText(bundlersPct)}
                sub={bundlersSub}
                tone={bundlersTone}
                title={bundlersTitle}
              />
              <MatrixCell
                label="Clusters"
                icon={<Graph size={12} weight="bold" aria-hidden className="shrink-0 text-[#9c9ca6]" />}
                value={shareText(clusteredPct)}
                sub={clustersSub}
                tone={clustersTone}
                title={clustersTitle}
              />
              <MatrixCell
                label="Hidden / Fresh"
                icon={<EyeSlash size={12} weight="bold" aria-hidden className="shrink-0 text-[#9c9ca6]" />}
                value={shareText(hiddenFreshPct)}
                sub={hiddenFreshSub}
                tone={hiddenFreshTone}
                title={hiddenFreshTitle}
              />
            </dl>

            {/* Embedded compact interactive holder cluster graph */}
            <ClusterMap
              report={safety ? (safety.forensics ?? EMPTY_FORENSICS) : null}
              compact
              compactHeight={bubbleHeight}
              onOpenClusters={onOpenClusters}
            />

            {/* Compact real findings + single-line clean authorities summary */}
            <div className="relative border-t border-white/10 px-3 py-1">
              {onBubbleDrag && (
                <SplitHandle
                  orientation="horizontal"
                  label="Resize bubble map height"
                  valueNow={bubbleHeight}
                  valueMin={84}
                  valueMax={340}
                  onDragStart={onBubbleDragStart}
                  onDrag={onBubbleDrag}
                  onDragEnd={onBubbleDragEnd}
                  onStep={onBubbleStep}
                  onReset={onBubbleReset}
                  className="hidden xl:flex"
                />
              )}
              <ul className="text-[12.5px]">
                {displayedFindings.map((item) => {
                  if (item.kind === "cluster") {
                    const { cluster } = item;
                    const severe = isSevereCluster(cluster);
                    const clusterTitle = formatClusterTitle(cluster);
                    return (
                      <li key={item.key} title={formatClusterTooltip(cluster)}>
                        <button
                          type="button"
                          onClick={onOpenClusters}
                          className="group -mx-1.5 flex min-h-[22px] w-[calc(100%+12px)] items-center gap-2 rounded-[6px] px-1.5 text-left transition-colors hover:bg-white/[0.06]"
                        >
                          <WarningCircle
                            size={14}
                            weight="fill"
                            aria-label={severe ? "High risk" : "Warning"}
                            className={`shrink-0 ${severe ? "text-down" : "text-accent"}`}
                          />
                          <span className="min-w-0 flex-1 truncate leading-tight text-white/90">
                            <span>{clusterTitle}</span>
                            <span className="mx-1 text-white/40">·</span>
                            <span className="tabular-nums text-white/70">{cluster.count}w</span>
                            <span className="mx-1 text-white/40">·</span>
                            <span className="font-semibold tabular-nums text-white">
                              {shareText(cluster.totalPct)}
                            </span>
                          </span>
                          <CaretRight
                            size={12}
                            weight="bold"
                            aria-hidden
                            className="shrink-0 text-white/55 transition-colors group-hover:text-white/90"
                          />
                        </button>
                      </li>
                    );
                  }

                  return (
                    <li
                      key={item.key}
                      title={item.says || undefined}
                      className="flex min-h-[22px] items-center gap-2"
                    >
                      <WarningCircle
                        size={14}
                        weight="fill"
                        aria-label={item.severity === "bad" ? "High risk" : "Warning"}
                        className={`shrink-0 ${item.severity === "bad" ? "text-down" : "text-accent"}`}
                      />
                      <span className="min-w-0 flex-1 truncate leading-tight text-white/90">
                        {item.label}
                      </span>
                    </li>
                  );
                })}

                {displayedFindings.length === 0 && safety && (
                  <li className="flex min-h-[22px] items-center gap-2">
                    <CheckCircle
                      size={14}
                      weight="fill"
                      aria-label="Clean"
                      className="shrink-0 text-up"
                    />
                    <span className="min-w-0 flex-1 truncate leading-tight text-white/85">
                      No bundlers, hidden splits or active authorities
                    </span>
                  </li>
                )}

                {displayedFindings.length === 0 && !safety && (
                  <li className="flex min-h-[22px] items-center gap-2 text-white/65">
                    <span
                      aria-hidden
                      className="size-[14px] shrink-0 rounded-full border-2 border-white/20"
                    />
                    <span className="min-w-0 flex-1 truncate leading-tight">
                      Checking authorities and holder risks
                    </span>
                  </li>
                )}
              </ul>

              {(cleanSummary.length > 0 || transferFeePct !== null) && (
                <p className="truncate pt-1 text-[11.5px] leading-tight text-white/65">
                  {cleanSummary.join(" · ")}
                  {transferFeePct !== null && (
                    <>
                      {cleanSummary.length > 0 && <span className="mx-1 text-white/40">·</span>}
                      <span className={transferFeePct > 5 ? "text-down" : "text-accent"}>
                        Tax {percent(transferFeePct, false)}
                      </span>
                    </>
                  )}
                </p>
              )}
            </div>

            {/* Compact dual Risk meter + Blood pixel Curve glass tube footer */}
            <div className="grid gap-1.5 border-t border-white/10 px-3 py-1.5">
              {/* 10-step Blood risk meter */}
              <div className="flex items-center gap-2.5 text-[12px] leading-none">
                <span className="shrink-0 text-white/65">Risk</span>
                <span aria-hidden className="flex h-[6px] flex-1 gap-[2px]">
                  {Array.from({ length: 10 }, (_, i) => (
                    <span
                      key={i}
                      className={`flex-1 ${
                        score !== null && score > i * 10
                          ? score > 60
                            ? "bg-down"
                            : score > 30
                              ? "bg-accent"
                              : "bg-up"
                          : "bg-white/10"
                      }`}
                    />
                  ))}
                </span>
                <span className="shrink-0 font-semibold tabular-nums text-white">
                  {score === null ? (
                    <span className="font-normal text-white/45">-</span>
                  ) : (
                    <>
                      {Math.round(score)} <span className="font-normal text-white/65">/ 100</span>
                    </>
                  )}
                </span>
              </div>

              {/* Blood pixel Curve glass tube */}
              <div>
                <div className="flex items-center justify-between gap-2 text-[12px] leading-tight">
                  <span className="inline-flex min-w-0 items-center gap-1.5 text-white/65">
                    {curveVenue.id !== "solana" && (
                      <VenueMark
                        venue={place?.dex}
                        launchpad={market?.launchpad}
                        bonded={market?.bonded}
                        size={13}
                        className="shrink-0"
                      />
                    )}
                    <span className={`truncate ${bonded ? "font-medium text-[#e8be59]" : ""}`}>
                      {bonded
                        ? "Left the curve"
                        : market?.launchpad
                          ? `Curve on ${market.launchpad}`
                          : "Curve"}
                    </span>
                  </span>
                  <span className="shrink-0 font-semibold tabular-nums text-white">
                    {bonded ? (
                      <>
                        {age((now - bonded) / 1000)} ago
                        {took && <span className="font-normal text-white/65"> after {took}</span>}
                      </>
                    ) : curveShare !== null ? (
                      `${part(curveShare * 100)} full`
                    ) : market && !market.launchpad ? (
                      <span className="font-normal text-white/65">Launched without one</span>
                    ) : (
                      <span className="font-normal text-white/45">-</span>
                    )}
                  </span>
                </div>
                {bonded ? (
                  <div
                    aria-hidden
                    className="relative mt-1 h-[10px] overflow-hidden border border-[#d4a843]/45 bg-[#1b1507] p-[2px]"
                  >
                    <div className="size-full bg-gradient-to-r from-[#9e7318] via-[#d4a843] to-[#f5cf6e]" />
                  </div>
                ) : (
                  <CompactTube key={mint} share={tubeShare} bare={tubeBare} known={market !== null} />
                )}
              </div>
            </div>
          </div>
        ) : (
          <InfoLinksTab
            mint={mint}
            market={market}
            place={place}
            symbol={symbol}
            transferFeePct={transferFeePct}
            now={now}
          />
        )}
      </div>
    </section>
  );
}

/** One compact hairline cell in the 3x2 holders & forensics matrix. */
function MatrixCell({
  label,
  icon,
  value,
  sub,
  subTone,
  tone,
  title,
}: {
  label: string;
  icon?: React.ReactNode;
  value: string;
  sub?: string;
  subTone?: string;
  tone: string;
  title?: string;
}) {
  return (
    <div title={title} className="flex min-w-0 flex-col items-center bg-panel px-2 py-1 text-center">
      <dt className="inline-flex max-w-full items-center justify-center gap-1 text-[10.5px] leading-none text-white/65">
        {icon}
        <span className="truncate">{label}</span>
      </dt>
      <dd className={`mt-0.5 text-[13.5px] font-semibold leading-tight tabular-nums ${tone}`}>
        {value}
      </dd>
      {sub !== undefined && (
        <p
          className={`mt-0.5 w-full truncate text-[10px] leading-none tabular-nums ${
            sub === "-" ? "text-white/40" : subTone ?? "text-white/65"
          }`}
        >
          {sub}
        </p>
      )}
    </div>
  );
}

/** Sub-tab 2: Copyable canonical addresses, launch metadata, external links, optional banner, and About text. */
function InfoLinksTab({
  mint,
  market,
  place,
  symbol,
  transferFeePct,
  now,
}: {
  mint: string;
  market: Market | null;
  place: Place | null;
  symbol: string;
  transferFeePct: number | null;
  now: number;
}) {
  const ownBanner = useBanner(market && !market.banner ? market.mint : null);
  const banner = safe(market?.banner ?? ownBanner);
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
    <div className="flex flex-col">
      {banner && <WideBanner key={banner} url={banner} />}

      {/* Copyable canonical on-chain addresses */}
      <dl className="border-b border-white/10 py-1 pl-3 pr-1">
        <AddressRow name="Coin" address={mint} />
        <AddressRow
          name={place?.curve && !market?.pool ? "Curve" : "Pool"}
          address={market?.pool ?? place?.pool ?? null}
        />
        <AddressRow name="Creator" address={market?.maker ?? null} />
      </dl>

      {/* Launch age, insiders share, and transfer tax */}
      <dl className="border-b border-white/10 px-3 py-1.5">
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
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 border-b border-white/10 px-3 py-2 text-[12.5px]">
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
    <div className="px-3 py-2.5">
      <h3 className="text-[12.5px] font-semibold text-white/85">About {symbol || "it"}</h3>
      <p
        className={`mt-1 whitespace-pre-line break-words text-[12.5px] leading-relaxed text-white/65 ${
          open ? "" : "line-clamp-5"
        }`}
      >
        {says}
      </p>
      {says.length > 180 && (
        <button
          type="button"
          onClick={() => setOpen((prev) => !prev)}
          aria-expanded={open}
          className="mt-1 h-7 text-[12.5px] font-semibold text-accent transition-colors hover:text-white"
        >
          {open ? "Show less" : "Show more"}
        </button>
      )}
    </div>
  );
}

/** Optional wide coin banner; collapses cleanly if broken or unavailable. */
function WideBanner({ url }: { url: string }) {
  const [state, setState] = useState<"wait" | "there" | "gone">("wait");
  if (state === "gone") return null;
  return (
    <div className="aspect-[3.5/1] overflow-hidden border-b border-white/10 bg-well">
      <img
        src={url}
        alt=""
        referrerPolicy="no-referrer"
        onLoad={() => setState("there")}
        onError={() => setState("gone")}
        className={`size-full object-cover transition-opacity duration-300 ${
          state === "there" ? "" : "opacity-0"
        }`}
      />
    </div>
  );
}

/** Compact 18px Blood pixel glass tube filled with dithered crimson blood; snaps immediately on graduation. */
function CompactTube({ share, bare, known }: { share: number; bare: boolean; known: boolean }) {
  const at = useRef(share);
  const wasKnown = useRef(known);

  const canvas = usePixels(3, 8, (field, now) => {
    const { width, height } = field;
    if (!wasKnown.current && known) {
      wasKnown.current = true;
      at.current = share;
    } else if (share >= 1 && at.current < 1) {
      at.current = 1;
    } else {
      at.current =
        Math.abs(share - at.current) < 0.002 ? share : at.current + (share - at.current) * 0.24;
    }

    const glass = bare ? 3 : 4;
    for (let x = 1; x < width - 1; x++) for (const y of [0, height - 1]) field.dot(x, y, glass);
    for (let y = 1; y < height - 1; y++) for (const x of [0, width - 1]) field.dot(x, y, glass);

    // Subtle 1px quarter notches along the bottom glass rim.
    if (!bare && height >= 4) {
      for (const quarter of [1, 2, 3]) {
        field.dot(Math.round((width * quarter) / 4), height - 2, 4);
      }
    }

    if (at.current <= 0 || width <= 4 || height <= 2) return;
    const innerW = width - 2;
    const full = at.current * innerW;
    const span = Math.max(height - 3, 1);

    for (let y = 1; y < height - 1; y++) {
      const edge = at.current < 1 ? full + 0.8 * Math.sin(y * 1.1 + now * 2.2) : full + 1;
      for (let x = 0; x < Math.min(edge, innerW); x++) {
        field.dot(
          x + 1,
          y,
          at.current < 1 && x > edge - 1.4
            ? 10
            : at.current < 1 && x > edge - 2.6
              ? 9
              : mix(8 - (3.4 * (y - 1)) / span, x, y),
        );
      }
    }
  });

  return (
    <div aria-hidden className="relative mt-1 h-[18px] overflow-hidden">
      <canvas ref={canvas} className="absolute left-0 top-0 [image-rendering:pixelated]" />
    </div>
  );
}
