"use client";

import { ArrowUpRight, CaretRight, CheckCircle, WarningCircle } from "@phosphor-icons/react";
import type { ClusterKind, ForensicsCluster, ForensicsReport } from "@/lib/forensics-read";
import type { Market } from "@/lib/market";
import { percent } from "@/lib/money";
import { type SafetyRisk, useChecked } from "@/lib/more";
import { ClusterMap, EMPTY_FORENSICS } from "./ClusterMap";

/** Below this threshold, pool liquidity is considered insufficiently locked. Percent. */
const LOCKED = 80;

const CLUSTER_TITLES: Record<ClusterKind, string> = {
  transfer: "Hidden transfer split",
  funder: "Shared funder",
  bundle: "Block-0 bundle",
  bridge: "Bridge / CEX burst",
};

function shareText(n: number | null): string {
  if (n === null || !Number.isFinite(n)) return "-";
  if (n <= 0) return "0%";
  if (n < 0.1) return "<0.1%";
  return percent(n, false);
}

type CoveredFlags = {
  liquidity: boolean;
  permanentDelegate: boolean;
  transferHook: boolean;
  transferFee: boolean;
  hasClusters: boolean;
  hasBundleCluster: boolean;
  hasTransferCluster: boolean;
  hasBridgeCluster: boolean;
};

/** Filters out risks already surfaced by dedicated authority or cluster findings above. */
function isCoveredRisk(risk: SafetyRisk, covered: CoveredFlags): boolean {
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
  if (covered.hasBridgeCluster && /\bbridge\s*\/\s*cex/i.test(name)) return true;
  return false;
}

type CriticalFinding = {
  key: string;
  severity: "bad" | "warn";
  label: string;
  says?: string;
};

function isSevereCluster(cluster: ForensicsCluster): boolean {
  if (cluster.totalPct >= 15) return true;
  if (cluster.kind === "bundle" && cluster.totalPct >= 10) return true;
  if (cluster.kind === "transfer" && cluster.totalPct >= 8) return true;
  if (cluster.kind === "bridge" && cluster.totalPct >= 10) return true;
  return false;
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
  const mintable = checked?.mintable ?? market?.mintable ?? null;
  const freezable = checked?.freezable ?? market?.freezable ?? null;
  const curve = (market?.launchpad != null && market.bonded === null && market.curve !== null) || lockKind === "curve";
  const permanentDelegate = checked?.permanentDelegate === true;
  const transferHook = checked?.transferHook === true;
  const transferFeePct = checked?.transferFeePct != null && checked.transferFeePct > 0 ? checked.transferFeePct : null;

  // 2x2 forensic summary metrics.
  const block0Count = forensics ? forensics.block0Bundlers.count : null;
  const delayedCount = forensics ? forensics.delayedBundlers.count : null;
  const bundlersPct = forensics
    ? Math.min(100, forensics.block0Bundlers.pct + forensics.delayedBundlers.pct)
    : null;
  const bundlersSub = !forensics
    ? "-"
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

  const clusteredPct = forensics ? forensics.clusteredPct : null;
  const clusterCount = forensics ? forensics.clusters.length : null;
  const clustersSub = !forensics ? "-" : `${clusterCount} linked ${clusterCount === 1 ? "group" : "groups"}`;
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

  const hiddenPct = forensics ? forensics.hiddenSplits.pct : null;
  const hiddenCount = forensics ? forensics.hiddenSplits.count : null;
  const hiddenSub = !forensics ? "-" : `${hiddenCount} zero-buy`;
  const hiddenTone =
    hiddenPct === null
      ? "text-white/35"
      : hiddenPct >= 8
        ? "text-down"
        : hiddenPct >= 2
          ? "text-accent"
          : hiddenPct === 0
            ? "text-up"
            : "text-white";

  const bridgePct = forensics ? forensics.bridgeFunded.pct : null;
  const freshPct = forensics ? forensics.freshWallets.pct : null;
  const freshBridgePct = bridgePct !== null && freshPct !== null ? Math.max(bridgePct, freshPct) : null;
  const bridgeCount = forensics ? forensics.bridgeFunded.count : null;
  const freshCount = forensics ? forensics.freshWallets.count : null;
  const freshBridgeSub = !forensics
    ? "-"
    : bridgeCount! > 0
      ? `${bridgeCount} bridge · ${freshCount} fresh`
      : `${freshCount} fresh <24h`;
  const freshBridgeTone =
    bridgePct === null || freshPct === null
      ? "text-white/35"
      : bridgePct >= 10 || freshPct >= 20
        ? "text-down"
        : bridgePct >= 4 || freshPct >= 10
          ? "text-accent"
          : bridgePct === 0 && freshPct === 0
            ? "text-up"
            : "text-white";

  // Critical authority, Token-2022, and LP-lock findings (only rendered when dangerous or notable).
  const criticalFindings: CriticalFinding[] = [];
  if (market?.copies && market.copies !== mint) {
    criticalFindings.push({
      key: "impersonator",
      severity: "warn",
      label: "Impersonates another coin",
      says: "This token mirrors the branding of an existing coin.",
    });
  }
  if (mintable === true) {
    criticalFindings.push({
      key: "mintable",
      severity: "bad",
      label: "Mint authority active — owner can print coins",
      says: "Mint authority is not revoked and can expand supply at any time.",
    });
  }
  if (freezable === true) {
    criticalFindings.push({
      key: "freezable",
      severity: "bad",
      label: "Freeze authority active — owner can freeze wallets",
      says: "Freeze authority can lock holder token accounts and prevent selling.",
    });
  }
  if (permanentDelegate) {
    criticalFindings.push({
      key: "permanent-delegate",
      severity: "bad",
      label: "Permanent delegate active",
      says: "A permanent delegate can transfer or burn tokens from any holder wallet.",
    });
  }
  if (transferHook) {
    criticalFindings.push({
      key: "transfer-hook",
      severity: "warn",
      label: "Transfer hook program active",
      says: "A custom program runs on every transfer and can restrict or block trading.",
    });
  }
  if (transferFeePct !== null) {
    criticalFindings.push({
      key: "transfer-fee",
      severity: transferFeePct > 5 ? "bad" : "warn",
      label: `${percent(transferFeePct, false)} transfer fee`,
      says: "A Token-2022 transfer fee is taken on every buy, sell, or transfer.",
    });
  }
  if (!curve && locked !== null && locked < LOCKED) {
    criticalFindings.push({
      key: "lp-unlocked",
      severity: locked < 20 ? "bad" : "warn",
      label: locked > 0 ? `Only ${percent(locked, false)} LP locked` : "LP is not locked",
      says: "Unlocked pool liquidity can be withdrawn by the LP holder.",
    });
  }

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
          hasBundleCluster: topClusters.some((c) => c.kind === "bundle"),
          hasTransferCluster: topClusters.some((c) => c.kind === "transfer"),
          hasBridgeCluster: topClusters.some((c) => c.kind === "bridge"),
        }),
    )
    .slice(0, 4);

  const hasFindings = criticalFindings.length > 0 || topClusters.length > 0 || extraRisks.length > 0;

  // Compact 1-line boilerplate footer summarizing revoked authorities and clean LP state.
  const cleanSummary: string[] = [];
  if (mintable === false && freezable === false) {
    cleanSummary.push("Mint & freeze revoked");
  } else if (mintable === false) {
    cleanSummary.push("Mint revoked");
  } else if (freezable === false) {
    cleanSummary.push("Freeze revoked");
  }
  if (curve) {
    cleanSummary.push("Bonding curve");
  } else if (lockKind === "burned" && locked !== null && locked >= LOCKED) {
    cleanSummary.push("LP burned");
  } else if (locked !== null && locked >= LOCKED) {
    cleanSummary.push("LP locked");
  }
  if (checked?.mutable === false) {
    cleanSummary.push("Immutable");
  }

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
            href={`https://explorer.solana.com/address/${mint}`}
            target="_blank"
            rel="noreferrer nofollow"
            className="flex h-8 items-center gap-1 whitespace-nowrap rounded-[8px] px-2 text-[12.5px] text-white/65 transition-colors hover:bg-white/10 hover:text-white"
          >
            On-chain <ArrowUpRight size={14} weight="bold" />
          </a>
        </div>
      </header>

      {/* Top 2x2 hairline forensics stat grid */}
      <dl className="grid grid-cols-2 gap-px bg-white/10">
        <StatCell label="Bundlers" value={shareText(bundlersPct)} sub={bundlersSub} tone={bundlersTone} />
        <StatCell label="Clusters" value={shareText(clusteredPct)} sub={clustersSub} tone={clustersTone} />
        <StatCell label="Hidden splits" value={shareText(hiddenPct)} sub={hiddenSub} tone={hiddenTone} />
        <StatCell label="Fresh / Bridge" value={shareText(freshBridgePct)} sub={freshBridgeSub} tone={freshBridgeTone} />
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
          const title = CLUSTER_TITLES[cluster.kind];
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
                <span className="mx-1.5 text-white/30">·</span>
                <span className="tabular-nums text-white/65">{countLabel}</span>
                <span className="mx-1.5 text-white/30">·</span>
                <span className="font-semibold tabular-nums text-white">{pctLabel}</span>
              </span>
              {onOpenClusters && (
                <CaretRight
                  size={13}
                  weight="bold"
                  aria-hidden
                  className="shrink-0 text-white/35 transition-colors group-hover:text-white/80"
                />
              )}
            </>
          );

          return (
            <li key={`cluster-${cluster.id}`} title={cluster.label || undefined}>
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
          <li className="flex min-h-9 items-center gap-2.5 py-1 text-white/40">
            <span aria-hidden className="size-[18px] shrink-0 rounded-full border-2 border-white/15" />
            <span className="leading-snug">Checking authorities and holder risks</span>
          </li>
        )}
      </ul>

      {/* Compact 1-line boilerplate summary for clean authorities / LP */}
      {cleanSummary.length > 0 && (
        <p className="border-t border-white/10 px-4 py-2 text-[13px] leading-snug text-white/50">
          {cleanSummary.join(" · ")}
        </p>
      )}

      {/* Ten-step Risk score meter */}
      <div className="flex items-center gap-3 border-t border-white/10 px-4 py-3 text-[14px] text-white/60">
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
            <span className="font-normal text-white/40">-</span>
          ) : (
            <>
              {Math.round(score)} <span className="font-normal text-white/60">of 100</span>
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
}: {
  label: string;
  value: string;
  sub: string;
  tone: string;
}) {
  return (
    <div className="bg-panel px-3.5 py-2.5">
      <dt className="text-[12px] text-white/55">{label}</dt>
      <dd className={`mt-0.5 text-[18px] font-semibold leading-6 tabular-nums ${tone}`}>{value}</dd>
      <p className={`mt-0.5 truncate text-[12px] tabular-nums ${sub === "-" ? "text-white/30" : "text-white/45"}`}>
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
