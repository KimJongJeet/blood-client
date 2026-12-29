"use client";

import { ArrowUpRight, CaretRight, CheckCircle, WarningCircle } from "@phosphor-icons/react";
import { elsewhere } from "@/lib/block";
import type {
  ClusterKind,
  CreatorFunderSummary,
  ForensicsBucket,
  ForensicsCluster,
  ForensicsReport,
} from "@/lib/forensics-read";
import { short } from "@/lib/format";
import type { Market } from "@/lib/market";
import { age, percent } from "@/lib/money";
import { type SafetyReport, type SafetyRisk, useChecked } from "@/lib/more";
import { ClusterMap, EMPTY_FORENSICS } from "./ClusterMap";

/** Below this threshold, pool liquidity is considered insufficiently locked. Percent. */
export const LOCKED = 80;

export const CLUSTER_TITLES: Record<ClusterKind, string> = {
  bundle: "Block-0 bundle",
  transfer: "Hidden transfer split",
  hop2: "2-hop sybil tree",
  funder: "Shared mother funder",
  bridge: "Coordinated bridge burst",
  sync: "Same-slot buy wave",
};

const RAW_ADDR_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

function cleanRootLabel(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || RAW_ADDR_RE.test(trimmed)) return null;
  return trimmed;
}

function formatSol(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0";
  if (n < 0.01) return "<0.01";
  return Number(n.toFixed(n >= 10 ? 1 : 2)).toString();
}

function readBucketMetrics(
  bucket: ForensicsBucket | null | undefined,
  fallbackClusters: readonly ForensicsCluster[],
): { count: number; pct: number; present: boolean } {
  if (bucket) {
    return {
      count: Number.isFinite(bucket.count) ? Math.max(0, Math.floor(bucket.count)) : 0,
      pct: Number.isFinite(bucket.pct) ? Math.min(100, Math.max(0, bucket.pct)) : 0,
      present: true,
    };
  }
  return {
    count: fallbackClusters.reduce((sum, c) => sum + c.count, 0),
    pct: Math.min(
      100,
      fallbackClusters.reduce((sum, c) => sum + (Number.isFinite(c.totalPct) ? c.totalPct : 0), 0),
    ),
    present: false,
  };
}

export function hasClusterKind(
  clusters: readonly ForensicsCluster[],
  target: ClusterKind,
): boolean {
  return clusters.some((cluster) => cluster.kind === target);
}

export type DetectiveMetrics = {
  cabalPct: number | null;
  hop2ClusterCount: number;
  multiHopCount: number;
  multiHopPct: number;
  hasMultiHopBucket: boolean;
  syncCount: number;
  syncPct: number;
  hasSyncBucket: boolean;
  mixerCount: number;
  mixerPct: number;
  creatorFunder: CreatorFunderSummary | null;
};

/** Extracts optional deep-forensics signals defensively from a ForensicsReport. */
export function getDetectiveMetrics(forensics: ForensicsReport | null): DetectiveMetrics {
  if (!forensics) {
    return {
      cabalPct: null,
      hop2ClusterCount: 0,
      multiHopCount: 0,
      multiHopPct: 0,
      hasMultiHopBucket: false,
      syncCount: 0,
      syncPct: 0,
      hasSyncBucket: false,
      mixerCount: 0,
      mixerPct: 0,
      creatorFunder: null,
    };
  }

  const hop2Clusters = forensics.clusters.filter((c) => c.kind === "hop2");
  const syncClusters = forensics.clusters.filter((c) => c.kind === "sync");
  const multiHop = readBucketMetrics(forensics.multiHopTrees, hop2Clusters);
  const sync = readBucketMetrics(forensics.syncWaves, syncClusters);

  const mixerNodes = forensics.nodes.filter(
    (node) => node.funderKind === "mixer" || node.grandparentKind === "mixer",
  );
  const mixerPct = Math.min(
    100,
    mixerNodes.reduce((sum, node) => sum + (Number.isFinite(node.pct) ? node.pct : 0), 0),
  );

  const cabalPct =
    typeof forensics.cabalPct === "number" && Number.isFinite(forensics.cabalPct)
      ? Math.min(100, Math.max(0, forensics.cabalPct))
      : null;

  return {
    cabalPct,
    hop2ClusterCount: hop2Clusters.length,
    multiHopCount: multiHop.count,
    multiHopPct: multiHop.pct,
    hasMultiHopBucket: multiHop.present,
    syncCount: sync.count,
    syncPct: sync.pct,
    hasSyncBucket: sync.present,
    mixerCount: mixerNodes.length,
    mixerPct,
    creatorFunder: forensics.creatorFunder ?? null,
  };
}

export function creatorFunderLabel(funder: CreatorFunderSummary): string {
  const trimmed = funder.label?.trim();
  if (trimmed) return trimmed;
  if (funder.kind === "mixer") return "mixer";
  if (funder.kind === "bridge") return "bridge";
  if (funder.kind === "cex") return "CEX";
  if (funder.kind === "bot") return "bot";
  if (funder.address) return short(funder.address, 4);
  return "unknown funder";
}

export function formatCreatorFunderSub(
  funder: CreatorFunderSummary | null,
): { text: string; tone: string } | null {
  if (!funder) return null;
  if (funder.kind !== "mixer" && funder.kind !== "bridge" && funder.kind !== "cex") {
    return null;
  }
  const label = creatorFunderLabel(funder);
  const tone =
    funder.kind === "mixer"
      ? "text-down"
      : funder.kind === "bridge"
        ? "text-accent"
        : "text-white/65";
  return { text: `via ${label}`, tone };
}

export function formatCreatorFunderTitle(
  funder: CreatorFunderSummary | null,
  base = "Share still held by the creator wallet",
): string {
  if (!funder) return base;
  const parts: string[] = [base];
  const label = creatorFunderLabel(funder);
  const kindTag = funder.kind && funder.kind !== "wallet" ? ` (${funder.kind})` : "";
  parts.push(`Funded via ${label}${kindTag}`);
  if (typeof funder.fundedSol === "number" && Number.isFinite(funder.fundedSol) && funder.fundedSol > 0) {
    parts.push(`${formatSol(funder.fundedSol)} SOL`);
  }
  const gpLabel = funder.grandparentLabel?.trim() || (funder.grandparent ? short(funder.grandparent, 4) : null);
  if (gpLabel) {
    const gpKind =
      funder.grandparentKind && funder.grandparentKind !== "wallet"
        ? ` (${funder.grandparentKind})`
        : "";
    parts.push(`Origin: ${gpLabel}${gpKind}`);
  }
  return parts.join(" · ");
}

/** Concise inline title for a detected cluster row, surfacing rootLabel or 2-hop cues cleanly. */
export function formatClusterTitle(cluster: ForensicsCluster): string {
  const { kind } = cluster;
  const rootLabel = cleanRootLabel(cluster.rootLabel);
  const isTwoHop = kind === "hop2" || (typeof cluster.hopDepth === "number" && cluster.hopDepth >= 2);

  if (kind === "hop2") {
    if (!rootLabel) return CLUSTER_TITLES.hop2;
    return /^2-?hop\b/i.test(rootLabel) ? rootLabel : `2-hop via ${rootLabel}`;
  }
  if (kind === "bridge") {
    if (!rootLabel) return CLUSTER_TITLES.bridge;
    if (/^coordinated\b/i.test(rootLabel)) return rootLabel;
    return isTwoHop ? `2-hop ${rootLabel}` : `Coordinated ${rootLabel}`;
  }
  if (kind === "funder") {
    if (rootLabel) return isTwoHop ? `2-hop via ${rootLabel}` : `Funded via ${rootLabel}`;
    return isTwoHop ? "2-hop mother funder" : CLUSTER_TITLES.funder;
  }
  if (kind === "transfer") {
    if (isTwoHop) return "2-hop transfer split";
    return rootLabel ? `${rootLabel} split` : CLUSTER_TITLES.transfer;
  }
  return CLUSTER_TITLES[kind];
}

/** Rich hover tooltip for a cluster row using optional detective metadata. */
export function formatClusterTooltip(cluster: ForensicsCluster): string | undefined {
  const parts: string[] = [];

  const base = cluster.label?.trim() || CLUSTER_TITLES[cluster.kind];
  parts.push(base);

  const rootLabel = cluster.rootLabel?.trim() || null;
  if (rootLabel && !base.toLowerCase().includes(rootLabel.toLowerCase())) {
    parts.push(`Root: ${RAW_ADDR_RE.test(rootLabel) ? short(rootLabel, 4) : rootLabel}`);
  }
  if (typeof cluster.hopDepth === "number" && Number.isFinite(cluster.hopDepth) && cluster.hopDepth >= 2) {
    parts.push(`${Math.floor(cluster.hopDepth)}-hop tree`);
  }
  if (typeof cluster.totalFundedSol === "number" && Number.isFinite(cluster.totalFundedSol) && cluster.totalFundedSol > 0) {
    parts.push(`${formatSol(cluster.totalFundedSol)} SOL funded`);
  }
  if (typeof cluster.windowSec === "number" && Number.isFinite(cluster.windowSec) && cluster.windowSec >= 0) {
    parts.push(cluster.windowSec > 0 ? `within ${age(cluster.windowSec)}` : "same block");
  }
  if (typeof cluster.evidence === "string" && cluster.evidence.trim()) {
    parts.push(cluster.evidence.trim());
  }

  return parts.length > 0 ? parts.join(" · ") : undefined;
}

export function shareText(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return "-";
  if (n <= 0) return "0%";
  if (n < 0.1) return "<0.1%";
  return percent(n, false);
}

export type CoveredFlags = {
  liquidity: boolean;
  permanentDelegate: boolean;
  transferHook: boolean;
  transferFee: boolean;
  hasClusters: boolean;
  hasBundleCluster: boolean;
  hasTransferCluster: boolean;
  hasHop2Cluster?: boolean;
  hasBridgeCluster: boolean;
  hasSyncCluster?: boolean;
  hasCreatorFunder?: boolean;
};

/** Filters out risks already surfaced by dedicated authority or cluster findings above. */
export function isCoveredRisk(risk: SafetyRisk, covered: CoveredFlags): boolean {
  const name = risk.name;
  if (/\bmint(?:able|\s+authority)\b|\bcan\s+(?:mint|make\s+more)\b/i.test(name)) return true;
  if (/\bfreez(?:able|e\s+authority)\b|\bcan\s+freeze\b/i.test(name)) return true;
  if (
    covered.liquidity &&
    (/\b(?:lp|liquidity)\b.*\b(?:unlock|not\s+lock|lock(?:ed)?\b|burn)/i.test(name) ||
      /\b(?:unlock(?:ed)?|unburned)\b.*\b(?:lp|liquidity)\b/i.test(name) ||
      /\blp\s+(?:lock|burn)/i.test(name))
  ) {
    return true;
  }
  if (covered.permanentDelegate && /\bpermanent\s+delegate\b/i.test(name)) return true;
  if (covered.transferHook && /\btransfer\s+hook\b/i.test(name)) return true;
  if (covered.transferFee && /\btransfer\s+fee\b/i.test(name)) return true;
  if (covered.hasClusters && /\blinked\s+wallet\s+cluster/i.test(name)) return true;
  if (covered.hasBundleCluster && /\blaunch\s+bundle\b/i.test(name)) return true;
  if (covered.hasTransferCluster && /\b(?:hidden|direct)\s+transfer\s+splits?\b/i.test(name)) return true;
  if (covered.hasHop2Cluster && /\b(?:2-?hop|two-?hop|multi-?hop)\b|\bsybil\s+(?:tree|network)/i.test(name)) return true;
  if (
    covered.hasBridgeCluster &&
    /\bbridge\s*\/\s*cex|\bcoordinated\s+bridge|\bbridge\s+(?:burst|cluster|funded)/i.test(name)
  ) {
    return true;
  }
  if (
    covered.hasSyncCluster &&
    /\bsame-?slot\b|\bsync(?:ed|hronized)?\s+(?:buy|wave|cluster)|\bcoordinated\s+buy\s+wave/i.test(name)
  ) {
    return true;
  }
  if (
    covered.hasCreatorFunder &&
    /\b(?:creator|dev(?:eloper)?)\s+(?:funded|funding|mixer|bridge|washed)/i.test(name)
  ) {
    return true;
  }
  return false;
}

export type CriticalFinding = {
  key: string;
  severity: "bad" | "warn";
  label: string;
  says?: string;
};

export function isSevereCluster(cluster: ForensicsCluster): boolean {
  if (cluster.totalPct >= 15) return true;
  if (cluster.kind === "bundle" && cluster.totalPct >= 10) return true;
  if (cluster.kind === "transfer" && cluster.totalPct >= 8) return true;
  if (cluster.kind === "hop2" && (cluster.totalPct >= 6 || cluster.count >= 3)) return true;
  if (cluster.kind === "bridge" && cluster.totalPct >= 10) return true;
  if (cluster.kind === "sync" && (cluster.totalPct >= 8 || cluster.count >= 4)) return true;
  return false;
}

/** Builds ordered critical authority, Token-2022, creator-funder, and LP-lock findings. */
export function buildCriticalFindings({
  mint,
  market,
  safety,
  curve,
  compact = false,
}: {
  mint: string;
  market: Market | null;
  safety: SafetyReport | null;
  curve: boolean;
  compact?: boolean;
}): CriticalFinding[] {
  const locked = safety?.locked ?? null;
  const mintable = safety?.mintable ?? market?.mintable ?? null;
  const freezable = safety?.freezable ?? market?.freezable ?? null;
  const permanentDelegate = safety?.permanentDelegate === true;
  const transferHook = safety?.transferHook === true;
  const transferFeePct =
    safety?.transferFeePct != null && safety.transferFeePct > 0 ? safety.transferFeePct : null;
  const creatorFunder = getDetectiveMetrics(safety?.forensics ?? null).creatorFunder;

  const creatorFinding: CriticalFinding | null =
    creatorFunder && (creatorFunder.kind === "mixer" || creatorFunder.kind === "bridge")
      ? (() => {
          const label = creatorFunderLabel(creatorFunder);
          const solPart =
            typeof creatorFunder.fundedSol === "number" &&
            Number.isFinite(creatorFunder.fundedSol) &&
            creatorFunder.fundedSol > 0
              ? ` (${formatSol(creatorFunder.fundedSol)} SOL)`
              : "";
          const gpLabel =
            creatorFunder.grandparentLabel?.trim() ||
            (creatorFunder.grandparent ? short(creatorFunder.grandparent, 4) : null);
          const gpPart = gpLabel ? ` · Origin: ${gpLabel}` : "";
          return {
            key: "creator-funder",
            severity: creatorFunder.kind === "mixer" ? "bad" : "warn",
            label: `Creator funded via ${label}`,
            says: `Creator wallet was funded via ${label} (${creatorFunder.kind})${solPart}${gpPart}.`,
          };
        })()
      : null;

  const findings: CriticalFinding[] = [];
  if (market?.copies && market.copies !== mint) {
    findings.push({
      key: "impersonator",
      severity: "warn",
      label: "Impersonates another coin",
      says: "This token mirrors the branding of an existing coin.",
    });
  }
  if (mintable === true) {
    findings.push({
      key: "mintable",
      severity: "bad",
      label: compact ? "Mint authority active" : "Mint authority active — owner can print coins",
      says: "Mint authority is not revoked and can expand supply at any time.",
    });
  }
  if (freezable === true) {
    findings.push({
      key: "freezable",
      severity: "bad",
      label: compact ? "Freeze authority active" : "Freeze authority active — owner can freeze wallets",
      says: "Freeze authority can lock holder token accounts and prevent selling.",
    });
  }
  if (permanentDelegate) {
    findings.push({
      key: "permanent-delegate",
      severity: "bad",
      label: "Permanent delegate active",
      says: "A permanent delegate can transfer or burn tokens from any holder wallet.",
    });
  }
  if (creatorFinding?.severity === "bad") {
    findings.push(creatorFinding);
  }
  if (transferHook) {
    findings.push({
      key: "transfer-hook",
      severity: "warn",
      label: compact ? "Transfer hook active" : "Transfer hook program active",
      says: "A custom program runs on every transfer and can restrict or block trading.",
    });
  }
  if (transferFeePct !== null) {
    findings.push({
      key: "transfer-fee",
      severity: transferFeePct > 5 ? "bad" : "warn",
      label: `${percent(transferFeePct, false)} transfer fee`,
      says: "A Token-2022 transfer fee is taken on every buy, sell, or transfer.",
    });
  }
  if (!curve && locked !== null && locked < LOCKED) {
    findings.push({
      key: "lp-unlocked",
      severity: locked < 20 ? "bad" : "warn",
      label: locked > 0 ? `Only ${percent(locked, false)} LP locked` : "LP is not locked",
      says: "Unlocked pool liquidity can be withdrawn by the LP holder.",
    });
  }
  if (creatorFinding?.severity === "warn") {
    findings.push(creatorFinding);
  }
  return findings;
}

/** Builds clean revoked-authority & LP summary parts for the compact footer line. */
export function buildCleanSummary({
  market,
  safety,
  curve,
}: {
  market: Market | null;
  safety: SafetyReport | null;
  curve: boolean;
}): string[] {
  const locked = safety?.locked ?? null;
  const lockKind = safety?.lockKind ?? null;
  const mintable = safety?.mintable ?? market?.mintable ?? null;
  const freezable = safety?.freezable ?? market?.freezable ?? null;

  const items: string[] = [];
  if (mintable === false && freezable === false) {
    items.push("Mint & freeze revoked");
  } else if (mintable === false) {
    items.push("Mint revoked");
  } else if (freezable === false) {
    items.push("Freeze revoked");
  }
  if (curve) {
    items.push("Bonding curve");
  } else if (lockKind === "burned" && locked !== null && locked >= LOCKED) {
    items.push("LP burned");
  } else if (locked !== null && locked >= LOCKED) {
    items.push("LP locked");
  }
  if (safety?.mutable === false) {
    items.push("Immutable");
  }
  return items;
}

/** Real trader forensics: bundlers, wallet clusters, hidden splits, and critical authority risks. */
export function Safety({
  mint,
  market,
  onOpenClusters,
}: {
  mint: string;
  market: Market | null;
  onOpenClusters?: () => void;
}) {
  const checked = useChecked(mint);
  const forensics = checked?.forensics ?? null;
  const score = checked?.score ?? null;
  const locked = checked?.locked ?? null;
  const lockKind = checked?.lockKind ?? null;
  const curve = (market?.launchpad != null && market.bonded === null && market.curve !== null) || lockKind === "curve";
  const permanentDelegate = checked?.permanentDelegate === true;
  const transferHook = checked?.transferHook === true;
  const transferFeePct = checked?.transferFeePct != null && checked.transferFeePct > 0 ? checked.transferFeePct : null;

  const detective = getDetectiveMetrics(forensics);

  // 2x2 forensic summary metrics.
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
        ? `${block0Count} block-0 · ${syncCount} sync`
        : delayedCount! > 0
          ? `${delayedCount} delayed · ${syncCount} sync`
          : `${syncCount} sync wave`
      : block0Count! > 0
        ? `${block0Count} block-0${delayedCount! > 0 ? ` · ${delayedCount} delayed` : ""}`
        : delayedCount! > 0
          ? `${delayedCount} ${delayedCount === 1 ? "wallet" : "wallets"}`
          : "0 wallets";
  const bundlersTone =
    bundlersPct === null
      ? "text-white/35"
      : bundlersPct >= 10
        ? "text-down"
        : bundlersPct >= 4
          ? "text-accent"
          : bundlersPct === 0
            ? "text-up"
            : "text-white";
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
  const clustersSub = !forensics
    ? "-"
    : `${clusterCount} linked ${clusterCount === 1 ? "group" : "groups"}${
        detective.multiHopCount > 0 ? ` · ${detective.multiHopCount} 2-hop` : ""
      }`;
  const clustersTone =
    clusteredPct === null
      ? "text-white/35"
      : clusteredPct >= 15
        ? "text-down"
        : clusteredPct >= 6
          ? "text-accent"
          : clusteredPct === 0
            ? "text-up"
            : "text-white";
  const clustersTitle = forensics
    ? [
        `${clusterCount} linked wallet ${clusterCount === 1 ? "group" : "groups"} holding ${shareText(clusteredPct)}`,
        detective.cabalPct !== null ? `Cabal control: ${shareText(detective.cabalPct)}` : null,
        detective.hasMultiHopBucket || detective.multiHopCount > 0
          ? `2-hop trees: ${detective.multiHopCount} (${shareText(detective.multiHopPct)})`
          : null,
      ]
        .filter(Boolean)
        .join(" · ")
    : "Linked holder clusters and 2-hop sybil trees";

  const hiddenPct = forensics ? forensics.hiddenSplits.pct : null;
  const hiddenCount = forensics ? forensics.hiddenSplits.count : null;
  const hiddenDisplayPct =
    hiddenPct !== null ? Math.max(hiddenPct, detective.multiHopPct) : null;
  const hiddenSub = !forensics
    ? "-"
    : detective.multiHopCount > 0
      ? hiddenCount! > 0
        ? `${hiddenCount} zero-buy · ${detective.multiHopCount} 2-hop`
        : `${detective.multiHopCount} 2-hop sybil`
      : `${hiddenCount} zero-buy`;
  const hiddenTone =
    hiddenDisplayPct === null
      ? "text-white/35"
      : hiddenPct! >= 8 || detective.multiHopPct >= 6
        ? "text-down"
        : hiddenPct! >= 2 || detective.multiHopPct > 0
          ? "text-accent"
          : hiddenDisplayPct === 0
            ? "text-up"
            : "text-white";
  const hiddenTitle = forensics
    ? [
        `Hidden splits: ${hiddenCount} (${shareText(hiddenPct)})`,
        detective.hasMultiHopBucket || detective.multiHopCount > 0
          ? `2-hop trees: ${detective.multiHopCount} (${shareText(detective.multiHopPct)})`
          : null,
      ]
        .filter(Boolean)
        .join(" · ")
    : "Zero-buy transfer splits and 2-hop sybil trees";

  const bridgePct = forensics ? forensics.bridgeFunded.pct : null;
  const freshPct = forensics ? forensics.freshWallets.pct : null;
  const freshBridgePct =
    bridgePct !== null && freshPct !== null
      ? Math.max(bridgePct, freshPct, detective.mixerPct)
      : null;
  const bridgeCount = forensics ? forensics.bridgeFunded.count : null;
  const freshCount = forensics ? forensics.freshWallets.count : null;
  const freshBridgeSub = !forensics
    ? "-"
    : detective.mixerCount > 0
      ? `${detective.mixerCount} mixer · ${freshCount} fresh`
      : bridgeCount! > 0
        ? `${bridgeCount} bridge · ${freshCount} fresh`
        : `${freshCount} fresh <24h`;
  const freshBridgeTone =
    bridgePct === null || freshPct === null
      ? "text-white/35"
      : detective.mixerPct >= 4 || bridgePct >= 10 || freshPct >= 20
        ? "text-down"
        : detective.mixerPct > 0 || bridgePct >= 4 || freshPct >= 10
          ? "text-accent"
          : detective.mixerPct === 0 && bridgePct === 0 && freshPct === 0
            ? "text-up"
            : "text-white";
  const freshBridgeTitle = forensics
    ? [
        detective.mixerCount > 0
          ? `Mixer-funded: ${detective.mixerCount} (${shareText(detective.mixerPct)})`
          : null,
        `Bridge: ${bridgeCount} (${shareText(bridgePct)})`,
        `Fresh <24h: ${freshCount} (${shareText(freshPct)})`,
        detective.creatorFunder
          ? formatCreatorFunderTitle(detective.creatorFunder, "Creator")
          : null,
      ]
        .filter(Boolean)
        .join(" · ")
    : "Mixer, bridge-funded, and fresh launch wallets";

  // Critical authority, Token-2022, creator-funder, and LP-lock findings.
  const criticalFindings = buildCriticalFindings({
    mint,
    market,
    safety: checked,
    curve,
  });

  // Top 3 detected wallet clusters sorted by combined share.
  const topClusters = forensics
    ? [...forensics.clusters]
        .sort((a, b) => b.totalPct - a.totalPct || b.count - a.count || a.id - b.id)
        .slice(0, 3)
    : [];

  // Remaining non-duplicate risks (capped at 4).
  const extraRisks = (checked?.risks ?? [])
    .filter(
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
    )
    .slice(0, 4);

  const hasFindings = criticalFindings.length > 0 || topClusters.length > 0 || extraRisks.length > 0;

  // Compact 1-line boilerplate footer summarizing revoked authorities and clean LP state.
  const cleanSummary = buildCleanSummary({ market, safety: checked, curve });

  return (
    <section aria-label="Safety and clusters" className="card overflow-hidden">
      <header className="flex items-center justify-between gap-2 border-b border-white/10 py-2.5 pl-3.5 pr-2">
        <h2 className="whitespace-nowrap text-[15px] font-semibold">Safety &amp; clusters</h2>
        <div className="flex shrink-0 items-center gap-1">
          {onOpenClusters && (
            <button
              type="button"
              onClick={onOpenClusters}
              className="flex h-8 items-center whitespace-nowrap rounded-[8px] border border-white/15 bg-white/[0.04] px-2.5 text-[12.5px] font-semibold text-white/85 transition-colors hover:border-accent/60 hover:bg-[#2b070c] hover:text-white"
            >
              Cluster map
            </button>
          )}
          <a
            href={elsewhere("address", mint)}
            target="_blank"
            rel="noreferrer nofollow"
            title="Open in Blood Explorer"
            className="flex h-8 items-center gap-1 whitespace-nowrap rounded-[8px] px-2 text-[12.5px] text-white/65 transition-colors hover:bg-white/10 hover:text-white"
          >
            On-chain <ArrowUpRight size={14} weight="bold" />
          </a>
        </div>
      </header>

      {/* Top 2x2 hairline forensics stat grid */}
      <dl className="grid grid-cols-2 gap-px bg-white/10">
        <StatCell
          label="Bundlers"
          value={shareText(bundlersPct)}
          sub={bundlersSub}
          tone={bundlersTone}
          title={bundlersTitle}
        />
        <StatCell
          label="Clusters"
          value={shareText(clusteredPct)}
          sub={clustersSub}
          tone={clustersTone}
          title={clustersTitle}
        />
        <StatCell
          label="Hidden splits"
          value={shareText(hiddenDisplayPct)}
          sub={hiddenSub}
          tone={hiddenTone}
          title={hiddenTitle}
        />
        <StatCell
          label="Fresh / Bridge"
          value={shareText(freshBridgePct)}
          sub={freshBridgeSub}
          tone={freshBridgeTone}
          title={freshBridgeTitle}
        />
      </dl>

      {/* Embedded compact interactive holder cluster graph */}
      <ClusterMap
        report={checked ? (checked.forensics ?? EMPTY_FORENSICS) : null}
        compact
        onOpenClusters={onOpenClusters}
      />

      {/* Real forensic & critical risk findings */}
      <ul className="border-t border-white/10 px-4 py-2 text-[14px]">
        {criticalFindings.map((item) => (
          <FindingRow key={item.key} severity={item.severity} says={item.says}>
            {item.label}
          </FindingRow>
        ))}

        {topClusters.map((cluster) => {
          const title = formatClusterTitle(cluster);
          const severe = isSevereCluster(cluster);
          const countLabel = `${cluster.count} ${cluster.count === 1 ? "wallet" : "wallets"}`;
          const pctLabel = shareText(cluster.totalPct);
          const content = (
            <>
              <WarningCircle
                size={18}
                weight="fill"
                aria-label={severe ? "High risk" : "Warning"}
                className={`shrink-0 ${severe ? "text-down" : "text-accent"}`}
              />
              <span className="min-w-0 flex-1 truncate leading-snug text-white/90">
                <span>{title}</span>
                <span className="mx-1.5 text-white/35">·</span>
                <span className="tabular-nums text-white/70">{countLabel}</span>
                <span className="mx-1.5 text-white/35">·</span>
                <span className="font-semibold tabular-nums text-white">{pctLabel}</span>
              </span>
              {onOpenClusters && (
                <CaretRight
                  size={13}
                  weight="bold"
                  aria-hidden
                  className="shrink-0 text-white/55 transition-colors group-hover:text-white/85"
                />
              )}
            </>
          );

          return (
            <li key={`cluster-${cluster.id}`} title={formatClusterTooltip(cluster)}>
              {onOpenClusters ? (
                <button
                  type="button"
                  onClick={onOpenClusters}
                  className="group -mx-1.5 flex min-h-9 w-[calc(100%+12px)] items-center gap-2.5 rounded-[8px] px-1.5 py-1 text-left transition-colors hover:bg-white/[0.06]"
                >
                  {content}
                </button>
              ) : (
                <div className="flex min-h-9 items-center gap-2.5 py-1">{content}</div>
              )}
            </li>
          );
        })}

        {extraRisks.map(({ name, says, bad }) => (
          <FindingRow key={name} severity={bad ? "bad" : "warn"} says={says}>
            {name}
          </FindingRow>
        ))}

        {!hasFindings && checked && (
          <li className="flex min-h-9 items-center gap-2.5 py-1">
            <CheckCircle size={18} weight="fill" aria-label="Clean" className="shrink-0 text-up" />
            <span className="leading-snug text-white/90">
              No bundlers, hidden splits or active authorities found
            </span>
          </li>
        )}

        {!hasFindings && !checked && (
          <li className="flex min-h-9 items-center gap-2.5 py-1 text-white/65">
            <span aria-hidden className="size-[18px] shrink-0 rounded-full border-2 border-white/20" />
            <span className="leading-snug">Checking authorities and holder risks</span>
          </li>
        )}
      </ul>

      {/* Compact 1-line boilerplate summary for clean authorities / LP */}
      {cleanSummary.length > 0 && (
        <p className="border-t border-white/10 px-4 py-2 text-[13px] leading-snug text-white/65">
          {cleanSummary.join(" · ")}
        </p>
      )}

      {/* Ten-step Risk score meter */}
      <div className="flex items-center gap-3 border-t border-white/10 px-4 py-3 text-[14px] text-white/65">
        <span className="shrink-0">Risk</span>
        <span aria-hidden className="flex h-[8px] flex-1 gap-[3px]">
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
        <span className="shrink-0 text-[15px] font-semibold tabular-nums text-white">
          {score === null ? (
            <span className="font-normal text-white/55">-</span>
          ) : (
            <>
              {Math.round(score)} <span className="font-normal text-white/65">of 100</span>
            </>
          )}
        </span>
      </div>
    </section>
  );
}

/** One hairline forensic metric cell in the 2x2 top grid. */
function StatCell({
  label,
  value,
  sub,
  tone,
  title,
}: {
  label: string;
  value: string;
  sub: string;
  tone: string;
  title?: string;
}) {
  return (
    <div title={title} className="bg-panel px-3.5 py-2.5">
      <dt className="text-[12px] text-white/65">{label}</dt>
      <dd className={`mt-0.5 text-[18px] font-semibold leading-6 tabular-nums ${tone}`}>{value}</dd>
      <p className={`mt-0.5 truncate text-[12px] tabular-nums ${sub === "-" ? "text-white/40" : "text-white/65"}`}>
        {sub}
      </p>
    </div>
  );
}

/** One critical authority or risk finding row. */
function FindingRow({
  severity,
  says,
  children,
}: {
  severity: "bad" | "warn";
  says?: string;
  children: React.ReactNode;
}) {
  return (
    <li title={says || undefined} className="flex min-h-9 items-center gap-2.5 py-1">
      <WarningCircle
        size={18}
        weight="fill"
        aria-label={severity === "bad" ? "High risk" : "Warning"}
        className={`shrink-0 ${severity === "bad" ? "text-down" : "text-accent"}`}
      />
      <span className="leading-snug text-white/90">{children}</span>
    </li>
  );
}
