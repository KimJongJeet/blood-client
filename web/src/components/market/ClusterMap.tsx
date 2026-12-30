"use client";

import {
  ArrowCounterClockwise,
  ArrowRight,
  ArrowsOutSimple,
  ArrowUpRight,
  CaretDown,
  CaretRight,
  Check,
  Copy,
  CornersIn,
  CornersOut,
  Crosshair,
  Funnel,
  GitBranch,
  LinkSimple,
  MagnifyingGlass,
  MagnifyingGlassMinus,
  MagnifyingGlassPlus,
  Scan,
  X,
} from "@phosphor-icons/react";
import { type ReactNode, useCallback, useEffect, useId, useMemo, useState } from "react";
import { elsewhere } from "@/lib/block";
import type {
  ForensicsCluster,
  ForensicsEdge,
  ForensicsNode,
  ForensicsReport,
  FunderKind,
} from "@/lib/forensics-read";
import { short } from "@/lib/format";
import { age } from "@/lib/money";
import { openWalletXRay } from "@/lib/wallet-tracker";
import {
  ClusterMapGraph,
  computeGraphLayout,
  formatShare,
  matchesGraphFilter,
  type GraphFilterId,
  type GraphLayout,
  type PlacedGraphNode,
} from "./ClusterMapGraph";
import { Look, useCopy } from "./parts";

export const EMPTY_FORENSICS: ForensicsReport = {
  birthSlot: null,
  analyzedHolders: 0,
  block0Bundlers: { count: 0, pct: 0, wallets: [] },
  delayedBundlers: { count: 0, pct: 0, wallets: [] },
  hiddenSplits: { count: 0, pct: 0, wallets: [] },
  freshWallets: { count: 0, pct: 0, wallets: [] },
  bridgeFunded: { count: 0, pct: 0, wallets: [] },
  clusteredPct: 0,
  clusters: [],
  nodes: [],
  edges: [],
};

// Defensive extended views for optional multi-hop, hub, and creator provenance fields from forensics-read.
type ExtendedFunderKind = FunderKind | string;

type ExtNode = ForensicsNode & {
  sells?: number | null;
  fundedSol?: number | null;
  grandparent?: string | null;
  grandparentLabel?: string | null;
  grandparentKind?: ExtendedFunderKind | null;
  grandparentSol?: number | null;
  grandparentAt?: number | null;
  firstSlot?: number | null;
  isHub?: boolean;
  hubLabel?: string | null;
};

type ExtEdge = ForensicsEdge & {
  sol?: number | null;
  pct?: number | null;
  slot?: number | null;
  directed?: boolean;
};

type ExtCluster = ForensicsCluster & {
  rootLabel?: string | null;
  evidence?: string | null;
  windowSec?: number | null;
  totalFundedSol?: number | null;
  hopDepth?: number | null;
};

type ExtCreatorFunder = {
  funder?: string | null;
  address?: string | null;
  funderLabel?: string | null;
  label?: string | null;
  funderKind?: ExtendedFunderKind | null;
  kind?: ExtendedFunderKind | null;
  fundedSol?: number | null;
  sol?: number | null;
  fundedAt?: number | null;
  preLaunchSec?: number | null;
  grandparent?: string | null;
  grandparentLabel?: string | null;
  grandparentKind?: ExtendedFunderKind | null;
  grandparentSol?: number | null;
};

type ExtReport = ForensicsReport & {
  madeAt?: number | null;
  cabalPct?: number | null;
  multiHopTrees?: number | { count?: number; pct?: number; wallets?: string[] } | null;
  syncWaves?: number | { count?: number; pct?: number; wallets?: string[] } | null;
  creatorFunder?: ExtCreatorFunder | null;
};

type ToneId = "crimson" | "amber" | "bone" | "neutral";

type ToneMeta = {
  id: ToneId;
  stroke: string;
  textClass: string;
  dotClass: string;
};

const TONES: Record<ToneId, ToneMeta> = {
  crimson: {
    id: "crimson",
    stroke: "#ef4444",
    textClass: "text-accent",
    dotClass: "bg-[#ef4444]",
  },
  amber: {
    id: "amber",
    stroke: "#f59e0b",
    textClass: "text-[#f59e0b]",
    dotClass: "bg-[#f59e0b]",
  },
  bone: {
    id: "bone",
    stroke: "#e5d8cf",
    textClass: "text-[#e5d8cf]",
    dotClass: "bg-[#e5d8cf]",
  },
  neutral: {
    id: "neutral",
    stroke: "rgba(255, 255, 255, 0.35)",
    textClass: "text-white/70",
    dotClass: "bg-white/35",
  },
};

const ROLE_LABELS: Record<string, string> = {
  creator: "Creator",
  bundler: "Block-0 bundler",
  delayed: "Delayed bundler",
  hop2: "2-hop sybil",
  multihop: "2-hop sybil",
  sybil: "2-hop sybil",
  hidden: "Hidden split",
  distributor: "Distributor",
  sync: "Sync wave",
  hub: "Mother wallet",
  mother: "Mother wallet",
  cluster: "Cluster member",
  bridge: "Bridge / CEX",
  fresh: "Fresh wallet",
};

const ROLE_PRIORITY: readonly string[] = [
  "creator",
  "bundler",
  "delayed",
  "hop2",
  "multihop",
  "sybil",
  "hidden",
  "distributor",
  "sync",
  "hub",
  "mother",
  "cluster",
  "bridge",
  "fresh",
];

const CLUSTER_KIND_TITLES: Record<string, string> = {
  hop2: "2-Hop Sybil Tree",
  multihop: "2-Hop Sybil Tree",
  sybil: "2-Hop Sybil Tree",
  bundle: "Launch Bundle",
  transfer: "Hidden Transfer Split",
  funder: "Shared Mother Funder",
  bridge: "Coordinated Bridge Burst",
  sync: "Same-Slot Sync Wave",
};

const GRAPH_FILTERS: readonly { id: GraphFilterId; label: string }[] = [
  { id: "all", label: "All" },
  { id: "bundlers", label: "Bundlers" },
  { id: "clusters", label: "Clusters" },
  { id: "hop2", label: "2-Hop" },
  { id: "hidden", label: "Splits" },
  { id: "bridge", label: "Bridge" },
];

const VIEWBOX = {
  inline: { width: 760, height: 460 },
  fullscreen: { width: 960, height: 600 },
} as const;

const asExtNode = (node: ForensicsNode): ExtNode => node as unknown as ExtNode;
const asExtEdge = (edge: ForensicsEdge): ExtEdge => edge as unknown as ExtEdge;
const asExtCluster = (cluster: ForensicsCluster): ExtCluster => cluster as unknown as ExtCluster;
const asExtReport = (report: ForensicsReport): ExtReport => report as unknown as ExtReport;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function safePct(value: number | null | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.min(100, value)
    : 0;
}

function hasRole(node: ForensicsNode, role: string): boolean {
  return (node.roles as readonly string[]).includes(role);
}

function isHubNode(node: ForensicsNode): boolean {
  const ext = asExtNode(node);
  if (typeof ext.isHub === "boolean") return ext.isHub;
  return (
    (Boolean(ext.hubLabel) && safePct(node.pct) === 0) ||
    hasRole(node, "hub") ||
    hasRole(node, "mother")
  );
}

function isMultiHopCluster(cluster: ForensicsCluster): boolean {
  const ext = asExtCluster(cluster);
  const kind = String(cluster.kind);
  return (
    (typeof ext.hopDepth === "number" && ext.hopDepth >= 2) ||
    kind === "hop2" ||
    kind === "multihop" ||
    kind === "sybil"
  );
}

function extractBucketCount(val: unknown): number {
  if (typeof val === "number" && Number.isFinite(val)) return Math.max(0, Math.floor(val));
  if (val && typeof val === "object" && "count" in val) {
    const c = (val as { count?: unknown }).count;
    if (typeof c === "number" && Number.isFinite(c)) return Math.max(0, Math.floor(c));
  }
  return 0;
}

function extractBucketPct(val: unknown): number | null {
  if (val && typeof val === "object" && "pct" in val) {
    const p = (val as { pct?: unknown }).pct;
    if (typeof p === "number" && Number.isFinite(p) && p >= 0) return p;
  }
  return null;
}

function toUnixSec(value: number | null | undefined): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
  return value > 1e12 ? Math.floor(value / 1000) : Math.floor(value);
}

function formatSol(value: number | null | undefined): string | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
  if (value < 0.01) return "<0.01 SOL";
  if (value < 10) return `${value.toFixed(2)} SOL`;
  if (value < 100) return `${value.toFixed(1)} SOL`;
  return `${Math.round(value)} SOL`;
}

function formatFunderKind(kind: ExtendedFunderKind | null | undefined): string | null {
  if (!kind || kind === "wallet") return null;
  if (kind === "cex") return "CEX";
  if (kind === "bridge") return "Bridge";
  if (kind === "mixer") return "Mixer";
  if (kind === "bot") return "Bot";
  return kind.charAt(0).toUpperCase() + kind.slice(1);
}

function formatFundingTiming(
  fundedAt: number | null | undefined,
  launchSec: number | null,
  nowSec: number | null,
): string | null {
  const sec = toUnixSec(fundedAt);
  if (sec === null) return null;
  if (launchSec !== null) {
    const delta = launchSec - sec;
    if (delta >= 0 && delta <= 86_400 * 7) {
      return `${age(delta)} pre-launch`;
    }
    if (delta < 0 && -delta <= 3_600) {
      return `+${age(-delta)} post-launch`;
    }
  }
  if (nowSec !== null) {
    return `${age(Math.max(0, nowSec - sec))} ago`;
  }
  return null;
}

function toneForNode(node: ForensicsNode): ToneMeta {
  if (hasRole(node, "creator") || hasRole(node, "bundler") || hasRole(node, "delayed")) {
    return TONES.crimson;
  }
  if (
    hasRole(node, "hop2") ||
    hasRole(node, "multihop") ||
    hasRole(node, "sybil") ||
    hasRole(node, "hidden") ||
    hasRole(node, "distributor") ||
    hasRole(node, "cluster") ||
    isHubNode(node) ||
    node.clusterId !== null
  ) {
    return TONES.amber;
  }
  if (hasRole(node, "bridge") || hasRole(node, "fresh") || hasRole(node, "sync")) {
    return TONES.bone;
  }
  return TONES.neutral;
}

function toneForCluster(cluster: ForensicsCluster): ToneMeta {
  const kind = String(cluster.kind);
  if (kind === "bundle") return TONES.crimson;
  if (isMultiHopCluster(cluster) || kind === "transfer" || kind === "funder") return TONES.amber;
  if (kind === "bridge" || kind === "sync") return TONES.bone;
  return TONES.amber;
}

function clusterKindTitle(cluster: ForensicsCluster, creatorAddress: string | null): string {
  const kind = String(cluster.kind);
  if (isMultiHopCluster(cluster)) return "2-Hop Sybil Tree";
  if (kind === "transfer") {
    return creatorAddress && cluster.root === creatorAddress
      ? "Creator Transfer Split"
      : "Hidden Transfer Split";
  }
  return CLUSTER_KIND_TITLES[kind] ?? `${kind.charAt(0).toUpperCase()}${kind.slice(1)} Cluster`;
}

function topRoleText(node: ForensicsNode): string {
  const ext = asExtNode(node);
  if (isHubNode(node)) {
    if (ext.hubLabel) return ext.hubLabel;
    if (node.funderLabel) return node.funderLabel;
    return "Mother wallet";
  }
  for (const role of ROLE_PRIORITY) {
    if (hasRole(node, role)) return ROLE_LABELS[role] ?? role;
  }
  if (node.funderLabel) return node.funderLabel;
  return node.clusterId !== null ? "Linked holder" : "Organic holder";
}

function roleSummaryText(node: ForensicsNode): string {
  const ext = asExtNode(node);
  const labels: string[] = [];
  for (const role of ROLE_PRIORITY) {
    if (hasRole(node, role)) {
      const label = ROLE_LABELS[role] ?? role;
      if (!labels.includes(label)) labels.push(label);
    }
  }
  if (isHubNode(node) && labels.length === 0) {
    labels.push(ext.hubLabel || "Mother wallet");
  }
  if (labels.length === 0) {
    return node.clusterId !== null ? "Linked holder" : "Organic holder";
  }
  return labels.join(" · ");
}

/** The line under the small map, and the least height at which the map above it can be read. */
const COMPACT_FOOT = 33;
const COMPACT_LEAST = 56;

function compactDimensions(compactHeight: number): { width: number; height: number } {
  return { width: 344, height: clamp(Math.round((compactHeight - COMPACT_FOOT) / 4) * 4, 84, 340) };
}

function buildClusterEvidence(cluster: ForensicsCluster): string {
  const ext = asExtCluster(cluster);
  if (ext.evidence && ext.evidence.trim().length > 0) return ext.evidence.trim();

  const parts: string[] = [`${cluster.count} ${cluster.count === 1 ? "wallet" : "wallets"}`];
  if (typeof ext.windowSec === "number" && Number.isFinite(ext.windowSec) && ext.windowSec > 0) {
    parts.push(`within ${age(ext.windowSec)}`);
  }
  const sol = formatSol(ext.totalFundedSol);
  if (sol) parts.push(sol);
  return parts.join(" · ");
}

function buildClusterRootLine(cluster: ForensicsCluster): string | null {
  const ext = asExtCluster(cluster);
  if (ext.rootLabel && ext.rootLabel.trim().length > 0) {
    return `via ${ext.rootLabel.trim()}`;
  }
  if (
    cluster.label &&
    cluster.label.trim().length > 0 &&
    cluster.label.toLowerCase() !== CLUSTER_KIND_TITLES[String(cluster.kind)]?.toLowerCase()
  ) {
    return cluster.label.trim();
  }
  if (cluster.root) {
    return `Mother ${short(cluster.root, 4)}`;
  }
  return null;
}

function searchMatchesNode(node: ForensicsNode, rawQuery: string): boolean {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return false;
  const ext = asExtNode(node);
  return (
    node.address.toLowerCase().includes(q) ||
    (node.funder?.toLowerCase().includes(q) ?? false) ||
    (node.funderLabel?.toLowerCase().includes(q) ?? false) ||
    (ext.grandparent?.toLowerCase().includes(q) ?? false) ||
    (ext.grandparentLabel?.toLowerCase().includes(q) ?? false) ||
    (ext.hubLabel?.toLowerCase().includes(q) ?? false)
  );
}

function estimateLaunchSec(report: ForensicsReport): number | null {
  const ext = asExtReport(report);
  const direct = toUnixSec(ext.madeAt);
  if (direct !== null) return direct;
  // Fall back to creator funder timestamp when preLaunchSec is provided.
  const cf = ext.creatorFunder;
  if (cf) {
    const cfAt = toUnixSec(cf.fundedAt);
    if (cfAt !== null && typeof cf.preLaunchSec === "number" && cf.preLaunchSec >= 0) {
      return cfAt + Math.floor(cf.preLaunchSec);
    }
  }
  return null;
}

function compactFundingHint(node: ForensicsNode): string | null {
  const ext = asExtNode(node);
  const sol = formatSol(ext.fundedSol);
  if (ext.grandparent || ext.grandparentLabel) {
    const origin = ext.grandparentLabel || short(ext.grandparent!, 3);
    return `2-hop via ${origin}${sol ? ` · ${sol}` : ""}`;
  }
  if (node.funderLabel || node.funder) {
    const src = node.funderLabel || short(node.funder!, 3);
    return `via ${src}${sol ? ` · ${sol}` : ""}`;
  }
  if (node.slotDelta === 0) return "Entered Block 0";
  if (node.buys === 0 && node.receivedPct > 0) {
    return `Split ${formatShare(node.receivedPct)} · 0 buys`;
  }
  return null;
}

function severityScore(node: ForensicsNode): number {
  const ext = asExtNode(node);
  let score = 0;
  if (hasRole(node, "creator")) score += 80;
  if (hasRole(node, "bundler") || node.slotDelta === 0) score += 70;
  if (hasRole(node, "hop2") || hasRole(node, "multihop") || hasRole(node, "sybil") || ext.grandparent) {
    score += 60;
  }
  if (hasRole(node, "hidden") || (node.buys === 0 && node.receivedPct > 0)) score += 55;
  if (hasRole(node, "distributor")) score += 50;
  if (hasRole(node, "delayed")) score += 45;
  if (hasRole(node, "bridge")) score += 40;
  if (hasRole(node, "sync")) score += 35;
  if (hasRole(node, "fresh")) score += 25;
  if (node.funder) score += 10;
  return score;
}

/** Interactive holder cluster & on-chain funding workbench in compact sidebar or full detective mode. */
export function ClusterMap({
  report,
  compact = false,
  compactHeight = 209,
  onPick,
  onOpenClusters,
}: {
  report: ForensicsReport | null;
  compact?: boolean;
  /** Pixels for the small map and the line under it. In less than a map needs only the line stands. */
  compactHeight?: number;
  onPick?: (wallet: string) => void;
  onOpenClusters?: () => void;
}) {
  const uid = useId().replace(/:/g, "");
  const [filter, setFilter] = useState<GraphFilterId>("all");
  const [hideUnlinked, setHideUnlinked] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [fullscreen, setFullscreen] = useState(false);
  const [hoveredWallet, setHoveredWallet] = useState<string | null>(null);
  const [selectedWallet, setSelectedWallet] = useState<string | null>(null);
  const [hoveredClusterId, setHoveredClusterId] = useState<number | null>(null);
  const [selectedClusterId, setSelectedClusterId] = useState<number | null>(null);
  const [focusClusterId, setFocusClusterId] = useState<number | null>(null);
  const [nowSec, setNowSec] = useState<number | null>(null);
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState<{ x: number; y: number }>({ x: 0, y: 0 });

  useEffect(() => {
    setNowSec(Math.floor(Date.now() / 1000));
    const timer = setInterval(() => setNowSec(Math.floor(Date.now() / 1000)), 30_000);
    return () => clearInterval(timer);
  }, []);

  // Escape key & scroll lock for fullscreen workbench lightbox.
  useEffect(() => {
    if (!fullscreen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setFullscreen(false);
    };
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.body.style.overflow = previousOverflow;
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [fullscreen]);

  const { width, height } = compact
    ? compactDimensions(compactHeight)
    : fullscreen
      ? VIEWBOX.fullscreen
      : VIEWBOX.inline;

  const layout = useMemo<GraphLayout | null>(
    () =>
      report
        ? computeGraphLayout(report, {
            compact,
            width,
            height,
            hideUnlinked: compact ? false : hideUnlinked,
          })
        : null,
    [report, compact, width, height, hideUnlinked],
  );

  const clusters = useMemo(() => {
    if (!report) return [];
    return [...report.clusters].sort(
      (a, b) => safePct(b.totalPct) - safePct(a.totalPct) || b.count - a.count || a.id - b.id,
    );
  }, [report]);

  const clusterById = useMemo(
    () => new Map(clusters.map((cluster, index) => [cluster.id, { cluster, index }])),
    [clusters],
  );

  const creatorAddress = useMemo(() => {
    if (!report) return null;
    return report.nodes.find((n) => hasRole(n, "creator"))?.address ?? null;
  }, [report]);

  const launchSec = useMemo(() => (report ? estimateLaunchSec(report) : null), [report]);

  // Resolve active pointers cleanly against current layout so token switches never leave stale refs.
  const lockedPlaced: PlacedGraphNode | null =
    selectedWallet && layout ? (layout.byAddress.get(selectedWallet) ?? null) : null;
  const hoverPlaced: PlacedGraphNode | null =
    hoveredWallet && layout ? (layout.byAddress.get(hoveredWallet) ?? null) : null;
  const lockedNode = lockedPlaced?.node ?? null;
  const hoverNode = hoverPlaced?.node ?? null;

  // Graph active highlight follows hover immediately; Dossier stays pinned to locked wallet to avoid hover flicker.
  const activeAddress = hoverNode?.address ?? lockedNode?.address ?? null;
  const dossierNode = lockedNode ?? hoverNode;

  const validSelectedClusterId =
    selectedClusterId !== null && clusterById.has(selectedClusterId) ? selectedClusterId : null;
  const validHoveredClusterId =
    hoveredClusterId !== null && clusterById.has(hoveredClusterId) ? hoveredClusterId : null;

  const activeClusterId =
    validHoveredClusterId ??
    validSelectedClusterId ??
    (hoverNode?.clusterId != null && clusterById.has(hoverNode.clusterId)
      ? hoverNode.clusterId
      : lockedNode?.clusterId != null && clusterById.has(lockedNode.clusterId)
        ? lockedNode.clusterId
        : null);

  const validFocusClusterId =
    focusClusterId !== null && clusterById.has(focusClusterId) ? focusClusterId : null;

  // Search matching set over current placed nodes.
  const trimmedSearch = searchQuery.trim();
  const searchMatches = useMemo<Set<string> | null>(() => {
    if (compact || !trimmedSearch || !layout) return null;
    const matched = new Set<string>();
    for (const placed of layout.nodes) {
      if (searchMatchesNode(placed.node, trimmedSearch)) {
        matched.add(placed.node.address);
      }
    }
    return matched;
  }, [compact, trimmedSearch, layout]);

  const hiddenSearchMatchCount = useMemo(() => {
    if (!report || !hideUnlinked || !trimmedSearch || (searchMatches?.size ?? 0) > 0) return 0;
    return report.nodes.filter((n) => searchMatchesNode(n, trimmedSearch)).length;
  }, [report, hideUnlinked, trimmedSearch, searchMatches]);

  // Highlight priority: live search > hover node > hover cluster > locked node > locked cluster > active filter.
  const highlightedSet = useMemo<Set<string> | null>(() => {
    if (!layout) return null;

    if (searchMatches) {
      return searchMatches;
    }
    if (hoverNode) {
      return layout.connected.get(hoverNode.address) ?? new Set([hoverNode.address]);
    }
    if (validHoveredClusterId !== null) {
      const entry = clusterById.get(validHoveredClusterId)!;
      const set = new Set<string>(entry.cluster.wallets);
      if (entry.cluster.root && layout.byAddress.has(entry.cluster.root)) {
        set.add(entry.cluster.root);
      }
      for (const p of layout.nodes) {
        if (p.node.clusterId === validHoveredClusterId) set.add(p.node.address);
      }
      return set;
    }
    if (lockedNode) {
      return layout.connected.get(lockedNode.address) ?? new Set([lockedNode.address]);
    }
    if (validSelectedClusterId !== null) {
      const entry = clusterById.get(validSelectedClusterId)!;
      const set = new Set<string>(entry.cluster.wallets);
      if (entry.cluster.root && layout.byAddress.has(entry.cluster.root)) {
        set.add(entry.cluster.root);
      }
      for (const p of layout.nodes) {
        if (p.node.clusterId === validSelectedClusterId) set.add(p.node.address);
      }
      return set;
    }
    if (!compact && filter !== "all") {
      return new Set(
        layout.nodes
          .filter((p) => matchesGraphFilter(p.node, filter))
          .map((p) => p.node.address),
      );
    }
    return null;
  }, [
    layout,
    searchMatches,
    hoverNode,
    validHoveredClusterId,
    lockedNode,
    validSelectedClusterId,
    compact,
    filter,
    clusterById,
  ]);

  const filterCounts = useMemo<Record<string, number>>(() => {
    const counts: Record<string, number> = {};
    const nodes = report?.nodes ?? [];
    for (const item of GRAPH_FILTERS) {
      counts[item.id] =
        item.id === "all"
          ? nodes.length
          : nodes.filter((n) => matchesGraphFilter(n, item.id)).length;
    }
    return counts;
  }, [report]);

  // Top suspicious unclustered holders (gives wallet-by-wallet intel even when clusters.length === 0).
  const unclusteredSuspects = useMemo(() => {
    if (!report) return [];
    const candidates = report.nodes.filter((n) => n.clusterId === null && !isHubNode(n));
    const flagged = candidates.filter(
      (n) =>
        n.roles.length > 0 ||
        n.slotDelta === 0 ||
        n.funder !== null ||
        n.receivedPct > 0 ||
        asExtNode(n).grandparent != null,
    );
    const pool = flagged.length > 0 ? flagged : clusters.length === 0 ? candidates : [];
    return [...pool]
      .sort(
        (a, b) =>
          severityScore(b) - severityScore(a) ||
          safePct(b.pct) - safePct(a.pct) ||
          a.address.localeCompare(b.address),
      )
      .slice(0, 8);
  }, [report, clusters.length]);

  const handleSelectNode = useCallback(
    (address: string | null) => {
      if (compact) {
        onOpenClusters?.();
        return;
      }
      if (address === null) {
        setSelectedWallet(null);
        setSelectedClusterId(null);
        setFocusClusterId(null);
        return;
      }
      setSelectedClusterId(null);
      setFocusClusterId(null);
      setSelectedWallet((prev) => (prev === address ? null : address));
    },
    [compact, onOpenClusters],
  );

  const handleSelectCluster = useCallback(
    (clusterId: number | null) => {
      if (compact) {
        onOpenClusters?.();
        return;
      }
      if (clusterId === null) {
        setSelectedClusterId(null);
        setFocusClusterId(null);
        return;
      }
      setSelectedWallet(null);
      setZoom(1);
      setPan({ x: 0, y: 0 });
      setSelectedClusterId((prev) => {
        const next = prev === clusterId ? null : clusterId;
        setFocusClusterId(next);
        return next;
      });
    },
    [compact, onOpenClusters],
  );

  const resetView = useCallback(() => {
    setZoom(1);
    setPan({ x: 0, y: 0 });
    setFocusClusterId(null);
  }, []);

  const adjustZoom = useCallback((delta: number) => {
    setZoom((current) => {
      const next = clamp(Math.round((current + delta) * 100) / 100, 0.7, 3.2);
      if (next === 1) setPan({ x: 0, y: 0 });
      return next;
    });
  }, []);

  const gridPatternId = `cluster-dots-${uid}`;
  const searchInputId = `cluster-search-${uid}`;

  // Loading state
  if (report === null) {
    if (compact) {
      return (
        <div className="overflow-hidden border-t border-white/10 bg-ink">
          <div
            style={{ height: compactHeight }}
            className="relative flex flex-col items-center justify-center gap-2 px-4 text-center"
          >
            <DotField patternId={gridPatternId} width={width} height={height} />
            <span
              aria-hidden
              className="relative size-5 rounded-full border border-blood/70 bg-blood/15 motion-safe:animate-pulse"
            />
            <p className="relative text-[12px] text-white/55">
              Tracing funding graph &amp; bundle clusters…
            </p>
          </div>
        </div>
      );
    }
    return (
      <div className="relative flex min-h-[420px] flex-1 flex-col items-center justify-center gap-3 bg-ink px-6 text-center">
        <DotField patternId={gridPatternId} width={680} height={420} />
        <span
          aria-hidden
          className="relative size-8 rounded-full border border-blood/70 bg-blood/15 motion-safe:animate-pulse"
        />
        <p className="relative text-[14.5px] text-white/60">
          Tracing on-chain funding trails &amp; bundle clusters…
        </p>
      </div>
    );
  }

  // Empty state
  if (!layout || layout.nodes.length === 0) {
    const emptyHidden = !compact && hideUnlinked && report.nodes.length > 0;
    if (compact) {
      return (
        <div className="overflow-hidden border-t border-white/10 bg-ink">
          <div
            style={{ height: compactHeight }}
            className="relative flex items-center justify-center px-4 text-center"
          >
            <DotField patternId={gridPatternId} width={width} height={height} />
            <p className="relative text-[12px] text-white/45">No holder cluster data yet.</p>
          </div>
        </div>
      );
    }
    return (
      <div className="relative flex min-h-[420px] flex-1 flex-col items-center justify-center gap-3 bg-ink px-6 text-center">
        <DotField patternId={gridPatternId} width={680} height={420} />
        <p className="relative text-[14.5px] text-white/55">
          {emptyHidden
            ? "No linked wallets or clusters to isolate."
            : "No holder cluster data yet."}
        </p>
        {emptyHidden && (
          <button
            type="button"
            onClick={() => setHideUnlinked(false)}
            className="relative inline-flex h-8 items-center gap-1.5 rounded-[7px] border border-white/15 bg-panel px-3 text-[12.5px] font-semibold text-white/85 transition-colors hover:border-white/30 hover:text-white"
          >
            Show all holders
          </button>
        )}
      </div>
    );
  }

  const extReport = asExtReport(report);
  const cabalPct = extReport.cabalPct != null ? safePct(extReport.cabalPct) : safePct(report.clusteredPct);
  const hasExplicitCabal = extReport.cabalPct != null;
  const nonHubCount = report.nodes.filter((n) => !isHubNode(n)).length;
  const analyzedCount = report.analyzedHolders || nonHubCount || layout.nodes.length;

  // COMPACT SIDEBAR PREVIEW MODE
  if (compact) {
    const hoverTone = hoverNode ? toneForNode(hoverNode) : null;
    const hoverExt = hoverNode ? asExtNode(hoverNode) : null;
    const hoverFunding = hoverNode ? compactFundingHint(hoverNode) : null;
    const hoverTitle = hoverNode
      ? isHubNode(hoverNode) && hoverExt?.hubLabel
        ? hoverExt.hubLabel
        : short(hoverNode.address, 4)
      : null;

    if (compactHeight < COMPACT_FOOT) return null;
    const drawing = compactHeight - COMPACT_FOOT;

    return (
      <div className="overflow-hidden border-t border-white/10 bg-ink">
        {drawing >= COMPACT_LEAST && (
        <div
          style={{ height: drawing }}
          className="relative w-full overflow-hidden"
        >
          <ClusterMapGraph
            layout={layout}
            compact
            width={width}
            height={height}
            highlightedSet={highlightedSet}
            activeAddress={activeAddress}
            selectedAddress={null}
            activeClusterId={activeClusterId}
            focusClusterId={null}
            zoom={1}
            pan={{ x: 0, y: 0 }}
            onPanChange={setPan}
            onZoomChange={setZoom}
            onHoverNode={setHoveredWallet}
            onSelectNode={handleSelectNode}
            onSelectCluster={handleSelectCluster}
            onCompactClick={onOpenClusters}
          />

          {/* Floating detective micro-tooltip inside canvas bounds, never overflowing */}
          {hoverNode && (
            <div
              role="status"
              aria-live="polite"
              className="pointer-events-none absolute bottom-1.5 left-1.5 z-10 max-w-[calc(100%-12px)] overflow-hidden rounded-[6px] border border-white/15 bg-[#09090b]/92 px-2 py-1 shadow-lg backdrop-blur-sm"
            >
              <div className="flex items-center gap-1.5 truncate text-[12px] leading-tight tabular-nums">
                <span className="shrink-0 font-mono font-semibold text-white">{hoverTitle}</span>
                <span aria-hidden className="text-white/25">·</span>
                <span className="shrink-0 font-semibold text-white">
                  {isHubNode(hoverNode) && hoverNode.pct === 0 ? "Hub" : formatShare(hoverNode.pct)}
                </span>
                <span aria-hidden className="text-white/25">·</span>
                <span className={`truncate font-medium ${hoverTone?.textClass ?? "text-white/65"}`}>
                  {topRoleText(hoverNode)}
                </span>
              </div>
              {hoverFunding && (
                <div className="mt-0.5 truncate text-[12px] leading-tight text-white/60 tabular-nums">
                  {hoverFunding}
                </div>
              )}
            </div>
          )}
        </div>
        )}

        {/* Clean single-row compact footer: bare typography + 1 clickable control */}
        <div className="flex h-8 items-center justify-between gap-2 border-t border-white/10 bg-panel px-2.5 py-1 text-[12px]">
          <div className="min-w-0 flex-1 truncate tabular-nums">
            {clusters.length > 0 ? (
              <span className="text-white/65">
                <span className="font-semibold text-white">{clusters.length}</span>{" "}
                {clusters.length === 1 ? "cluster" : "clusters"}
                <span className="mx-1.5 text-white/30">·</span>
                <span className="font-semibold text-accent">{formatShare(cabalPct)}</span>{" "}
                {hasExplicitCabal ? "cabal" : "linked"}
              </span>
            ) : cabalPct > 0 ? (
              <span className="text-white/65">
                <span className="font-semibold text-accent">{formatShare(cabalPct)}</span> linked
                <span className="mx-1.5 text-white/30">·</span>
                <span className="font-semibold text-white">{analyzedCount}</span> analyzed
              </span>
            ) : (
              <span className="text-white/55">
                No linked clusters
                <span className="mx-1.5 text-white/30">·</span>
                <span className="font-semibold text-white">{analyzedCount}</span> analyzed
              </span>
            )}
          </div>
          {onOpenClusters && (
            <button
              type="button"
              onClick={onOpenClusters}
              className="inline-flex h-6 shrink-0 items-center gap-1 rounded-[6px] border border-white/15 bg-white/[0.06] px-2 text-[12px] font-semibold text-white/85 transition-colors hover:border-white/30 hover:bg-white/[0.12] hover:text-white"
            >
              Investigate
              <ArrowsOutSimple size={11} weight="bold" />
            </button>
          )}
        </div>
      </div>
    );
  }

  // FULL DETECTIVE INVESTIGATION WORKBENCH (shared between inline Clusters tab and Fullscreen Lightbox Modal)
  const workbenchBody = (
    <div className="flex min-h-0 flex-1 flex-col bg-panel">
      {/* Compact Detective Summary Bar (6 bare hairline cells, zero pills) */}
      <DetectiveSummaryBar report={report} clusters={clusters} cabalPct={cabalPct} />

      {/* 1-line Creator Provenance Strip when creatorFunder exists */}
      {extReport.creatorFunder && (
        <CreatorProvenanceStrip
          creatorFunder={extReport.creatorFunder}
          launchSec={launchSec}
          nowSec={nowSec}
          hasNode={(addr) => layout.byAddress.has(addr)}
          onInspect={(addr) => {
            setSelectedClusterId(null);
            setFocusClusterId(null);
            setSelectedWallet(addr);
          }}
        />
      )}

      {/* Interactive Graph Toolbar — single crisp 34px row on desktop so inline canvas + legend fit 1440x900 */}
      <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 border-b border-white/10 bg-panel px-2 xl:h-[34px] xl:flex-nowrap xl:px-2.5">
        {/* Blood unified obsidian + crimson bottom-underline filter strip */}
        <div
          role="group"
          aria-label="Filter holder graph"
          className="flex h-[34px] min-w-0 items-center gap-0.5 overflow-x-auto [scrollbar-width:none]"
        >
          {GRAPH_FILTERS.map((item) => {
            const active = filter === item.id;
            const total = filterCounts[item.id] ?? 0;
            return (
              <button
                key={item.id}
                type="button"
                aria-pressed={active}
                onClick={() => {
                  setFilter(item.id);
                  setSelectedWallet(null);
                  setSelectedClusterId(null);
                  setFocusClusterId(null);
                }}
                className={`relative inline-flex h-full shrink-0 items-center whitespace-nowrap px-1.5 text-[12px] font-semibold transition-colors xl:px-2 ${
                  active
                    ? "bg-white/[0.05] text-white"
                    : "text-white/60 hover:bg-white/[0.04] hover:text-white/90"
                }`}
              >
                <span>{item.label}</span>
                {item.id !== "all" && total > 0 && (
                  <span className="ml-1 text-[12px] font-medium tabular-nums text-white/55">
                    {total}
                  </span>
                )}
                {active && (
                  <span aria-hidden className="absolute inset-x-0 bottom-0 h-[2px] bg-blood" />
                )}
              </button>
            );
          })}
        </div>

        {/* Right interactive controls: Linked only, Search, Zoom, Reset/Fit, Fullscreen */}
        <div className="flex shrink-0 items-center gap-1 py-0.5">
          <button
            type="button"
            aria-pressed={hideUnlinked}
            onClick={() => {
              setHideUnlinked((prev) => !prev);
              setZoom(1);
              setPan({ x: 0, y: 0 });
              setFocusClusterId(null);
            }}
            title="Hide unlinked organic holders to isolate coordinated clusters"
            className={`inline-flex h-[26px] shrink-0 items-center gap-1 whitespace-nowrap rounded-[6px] border px-2 text-[12px] font-semibold transition-colors ${
              hideUnlinked
                ? "border-accent/55 bg-[#2b070c] text-white hover:border-accent"
                : "border-white/12 bg-ink/60 text-white/65 hover:border-white/25 hover:text-white"
            }`}
          >
            <LinkSimple size={11} weight="bold" />
            <span>Linked only</span>
          </button>

          {/* Compact wallet search input */}
          <div className="relative flex items-center">
            <label htmlFor={searchInputId} className="sr-only">
              Search wallet address or funder label
            </label>
            <MagnifyingGlass
              size={11}
              weight="bold"
              aria-hidden
              className="pointer-events-none absolute left-2 text-white/45"
            />
            <input
              id={searchInputId}
              type="text"
              value={searchQuery}
              onChange={(event) => setSearchQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  setSearchQuery("");
                  return;
                }
                if (event.key === "Enter" && searchMatches && searchMatches.size > 0) {
                  const first = [...searchMatches][0];
                  setSelectedClusterId(null);
                  setFocusClusterId(null);
                  setSelectedWallet(first);
                }
              }}
              placeholder="Search wallet…"
              spellCheck={false}
              autoComplete="off"
              className="h-[26px] w-[112px] rounded-[6px] border border-white/12 bg-ink pl-6 pr-5 font-mono text-[12px] text-white placeholder:font-sans placeholder:text-white/40 focus:border-white/35 focus:outline-none xl:w-[132px]"
            />
            {searchQuery && (
              <button
                type="button"
                aria-label="Clear search"
                onClick={() => setSearchQuery("")}
                className="absolute right-1 grid size-4 place-items-center rounded text-white/50 transition-colors hover:text-white"
              >
                <X size={10} weight="bold" />
              </button>
            )}
          </div>

          {/* Zoom & Fullscreen icon controls */}
          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              onClick={() => adjustZoom(-0.35)}
              disabled={zoom <= 0.7}
              aria-label="Zoom out"
              title="Zoom out"
              className="grid size-[26px] place-items-center rounded-[6px] border border-white/12 bg-ink/80 text-white/70 transition-colors hover:border-white/25 hover:text-white disabled:cursor-default disabled:opacity-35"
            >
              <MagnifyingGlassMinus size={12} weight="bold" />
            </button>
            <button
              type="button"
              onClick={resetView}
              aria-label="Reset view and fit graph"
              title="Reset zoom and fit"
              className="grid size-[26px] place-items-center rounded-[6px] border border-white/12 bg-ink/80 text-white/70 transition-colors hover:border-white/25 hover:text-white"
            >
              {zoom !== 1 || pan.x !== 0 || pan.y !== 0 || validFocusClusterId !== null ? (
                <ArrowCounterClockwise size={12} weight="bold" />
              ) : (
                <Crosshair size={12} weight="bold" />
              )}
            </button>
            <button
              type="button"
              onClick={() => adjustZoom(0.35)}
              disabled={zoom >= 3.2}
              aria-label="Zoom in"
              title="Zoom in"
              className="grid size-[26px] place-items-center rounded-[6px] border border-white/12 bg-ink/80 text-white/70 transition-colors hover:border-white/25 hover:text-white disabled:cursor-default disabled:opacity-35"
            >
              <MagnifyingGlassPlus size={12} weight="bold" />
            </button>
            <button
              type="button"
              onClick={() => {
                setFullscreen((prev) => !prev);
                setZoom(1);
                setPan({ x: 0, y: 0 });
              }}
              aria-pressed={fullscreen}
              aria-label={fullscreen ? "Exit fullscreen workbench" : "Open fullscreen workbench"}
              title={fullscreen ? "Exit fullscreen (Esc)" : "Fullscreen detective view"}
              className={`grid size-[26px] place-items-center rounded-[6px] border transition-colors ${
                fullscreen
                  ? "border-accent/55 bg-[#2b070c] text-white hover:border-accent"
                  : "border-white/12 bg-ink/80 text-white/70 hover:border-white/25 hover:text-white"
              }`}
            >
              {fullscreen ? (
                <CornersIn size={12} weight="bold" />
              ) : (
                <CornersOut size={12} weight="bold" />
              )}
            </button>
          </div>
        </div>
      </div>

      {/* Main Split Workspace: Graph Left + Detective Dossier Right */}
      <div className="grid min-h-0 flex-1 grid-cols-1 lg:grid-cols-[minmax(0,1.55fr)_minmax(290px,340px)]">
        {/* Left Pane: Full Interactive Graph Canvas */}
        <div
          className={`relative flex min-w-0 flex-col overflow-hidden bg-ink ${
            fullscreen ? "min-h-0 flex-1" : "min-h-[260px] lg:min-h-0 lg:flex-1"
          }`}
        >
          {/* Subtle top-left bare graph telemetry */}
          <div className="pointer-events-none absolute left-3 top-2.5 z-10 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[12px] tabular-nums text-white/50">
            <span>
              <span className="font-semibold text-white/85">{analyzedCount}</span> analyzed
            </span>
            <span aria-hidden className="text-white/20">·</span>
            <span>
              <span className="font-semibold text-white/85">{layout.edges.length}</span>{" "}
              {layout.edges.length === 1 ? "link" : "links"}
            </span>
            {hideUnlinked && (
              <>
                <span aria-hidden className="text-white/20">·</span>
                <span className="text-accent">linked only</span>
              </>
            )}
            {searchMatches && (
              <>
                <span aria-hidden className="text-white/20">·</span>
                <span className={searchMatches.size > 0 ? "font-semibold text-white" : "text-accent"}>
                  {searchMatches.size} {searchMatches.size === 1 ? "match" : "matches"}
                </span>
              </>
            )}
          </div>

          {hiddenSearchMatchCount > 0 && (
            <div className="absolute left-3 top-8 z-10 flex items-center gap-2 text-[12px] text-white/65">
              <span>{hiddenSearchMatchCount} hidden by Linked only</span>
              <button
                type="button"
                onClick={() => setHideUnlinked(false)}
                className="font-semibold text-accent underline underline-offset-2 hover:text-white"
              >
                Show all
              </button>
            </div>
          )}

          {/* Graph canvas */}
          <div className="relative min-h-0 flex-1">
            <ClusterMapGraph
              layout={layout}
              compact={false}
              width={width}
              height={height}
              highlightedSet={highlightedSet}
              activeAddress={activeAddress}
              selectedAddress={lockedNode?.address ?? null}
              activeClusterId={activeClusterId}
              focusClusterId={validFocusClusterId}
              zoom={zoom}
              pan={pan}
              onPanChange={setPan}
              onZoomChange={setZoom}
              onHoverNode={setHoveredWallet}
              onSelectNode={handleSelectNode}
              onSelectCluster={handleSelectCluster}
              onCompactClick={onOpenClusters}
            />
          </div>

          {/* Bottom-left tactical legend + bottom-right pan/zoom hint */}
          <div className="pointer-events-none absolute inset-x-0 bottom-0 z-10 flex flex-wrap items-end justify-between gap-2 bg-gradient-to-t from-ink/90 via-ink/60 to-transparent px-3 pb-2 pt-4">
            <ul
              aria-label="Graph legend"
              className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px] text-white/60"
            >
              <li className="flex items-center gap-1.5">
                <span aria-hidden className="size-2 rounded-full bg-[#ef4444]" />
                <span>Bundler/Dev</span>
              </li>
              <li className="flex items-center gap-1.5">
                <span aria-hidden className="size-2 rounded-full bg-[#f59e0b]" />
                <span>Cluster/2-Hop</span>
              </li>
              <li className="flex items-center gap-1.5">
                <span aria-hidden className="size-2 rounded-full bg-[#e5d8cf]" />
                <span>Bridge/Sync</span>
              </li>
              <li className="flex items-center gap-1.5">
                <span aria-hidden className="size-2 rounded-full border border-white/30 bg-white/10" />
                <span>Organic</span>
              </li>
              <li className="flex items-center gap-1.5">
                <svg aria-hidden width={10} height={10} viewBox="0 0 10 10" className="shrink-0">
                  <polygon
                    points="9.2,5 7.1,8.6 2.9,8.6 0.8,5 2.9,1.4 7.1,1.4"
                    fill="rgba(245, 158, 11, 0.35)"
                    stroke="#f59e0b"
                    strokeWidth={1.2}
                  />
                </svg>
                <span>Hex = Mother / Funder Hub</span>
              </li>
            </ul>
            <span className="hidden text-[12px] text-white/35 xl:inline">
              Drag to pan · Scroll to zoom · Click to lock
            </span>
          </div>
        </div>

        {/* Right Pane: Detective Dossier & Conspiracy List */}
        <aside
          aria-label="Detective dossier and conspiracy list"
          className="flex min-h-0 flex-col overflow-y-auto border-t border-white/10 bg-panel [scrollbar-width:thin] lg:border-l lg:border-t-0"
        >
          {dossierNode ? (
            <WalletDossier
              node={dossierNode}
              locked={lockedNode?.address === dossierNode.address}
              layout={layout}
              report={report}
              creatorAddress={creatorAddress}
              clusterEntry={
                dossierNode.clusterId !== null
                  ? (clusterById.get(dossierNode.clusterId) ?? null)
                  : null
              }
              launchSec={launchSec}
              nowSec={nowSec}
              onUnlock={() => setSelectedWallet(null)}
              onPick={onPick}
              onInspectAddress={(address) => {
                if (layout.byAddress.has(address)) {
                  setSelectedClusterId(null);
                  setFocusClusterId(null);
                  setSelectedWallet(address);
                }
              }}
              onHoverAddress={setHoveredWallet}
              onSelectCluster={(id) => {
                setSelectedWallet(null);
                setZoom(1);
                setPan({ x: 0, y: 0 });
                setSelectedClusterId(id);
                setFocusClusterId(id);
              }}
            />
          ) : (
            <ConspiracyListPane
              clusters={clusters}
              unclusteredSuspects={unclusteredSuspects}
              cabalPct={cabalPct}
              creatorAddress={creatorAddress}
              layout={layout}
              selectedClusterId={validSelectedClusterId}
              hoveredClusterId={validHoveredClusterId}
              launchSec={launchSec}
              nowSec={nowSec}
              onHoverCluster={setHoveredClusterId}
              onSelectCluster={handleSelectCluster}
              onHoverWallet={setHoveredWallet}
              onSelectWallet={(wallet) => {
                if (layout.byAddress.has(wallet)) {
                  setSelectedClusterId(null);
                  setFocusClusterId(null);
                  setSelectedWallet(wallet);
                } else if (hideUnlinked) {
                  setHideUnlinked(false);
                  setSelectedClusterId(null);
                  setFocusClusterId(null);
                  setSelectedWallet(wallet);
                }
              }}
              onPick={onPick}
            />
          )}
        </aside>
      </div>
    </div>
  );

  if (fullscreen) {
    return (
      <>
        {/* Preserve layout slot smoothly behind the lightbox */}
        <div className="flex min-h-[380px] flex-1 items-center justify-center bg-ink px-4 text-center">
          <div className="space-y-2">
            <p className="text-[13px] text-white/55">Detective workbench is open in fullscreen.</p>
            <button
              type="button"
              onClick={() => setFullscreen(false)}
              className="inline-flex h-8 items-center gap-1.5 rounded-[7px] border border-white/15 bg-panel px-3 text-[12.5px] font-semibold text-white/85 transition-colors hover:border-white/30 hover:text-white"
            >
              <CornersIn size={13} weight="bold" />
              Return to tab
            </button>
          </div>
        </div>

        {/* Fullscreen Lightbox Modal */}
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Fullscreen holder forensics workbench"
          className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm"
          onClick={() => setFullscreen(false)}
        >
          <div
            onClick={(event) => event.stopPropagation()}
            className="fixed inset-3 z-50 flex flex-col overflow-hidden rounded-[12px] border border-white/15 bg-panel shadow-2xl"
          >
            <header className="flex h-10 shrink-0 items-center justify-between gap-3 border-b border-white/10 bg-[#09090b] px-3.5">
              <div className="flex min-w-0 items-center gap-2.5 text-[13px]">
                <span className="font-semibold text-white">Forensics workbench</span>
                <span aria-hidden className="text-white/25">·</span>
                <span className="truncate tabular-nums text-white/55">
                  <span className="font-semibold text-accent">{formatShare(cabalPct)}</span> cabal
                  <span className="mx-1.5 text-white/25">·</span>
                  <span className="font-semibold text-white">{clusters.length}</span>{" "}
                  {clusters.length === 1 ? "cluster" : "clusters"}
                  <span className="mx-1.5 text-white/25">·</span>
                  <span className="font-semibold text-white">{analyzedCount}</span> analyzed
                </span>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <span className="hidden font-mono text-[12px] text-white/35 sm:inline">ESC</span>
                <button
                  type="button"
                  onClick={() => setFullscreen(false)}
                  aria-label="Close fullscreen workbench"
                  className="inline-flex h-7 items-center gap-1 rounded-[6px] border border-white/15 bg-white/[0.06] px-2 text-[12px] font-semibold text-white/85 transition-colors hover:border-white/30 hover:bg-white/[0.12] hover:text-white"
                >
                  <X size={13} weight="bold" />
                  <span>Close</span>
                </button>
              </div>
            </header>
            {workbenchBody}
          </div>
        </div>
      </>
    );
  }

  return workbenchBody;
}

/** Top 6-cell hairline detective summary strip (bare typography, zero pills). */
function DetectiveSummaryBar({
  report,
  clusters,
  cabalPct,
}: {
  report: ForensicsReport;
  clusters: ForensicsCluster[];
  cabalPct: number;
}) {
  const ext = asExtReport(report);

  const fallbackMultiHopClusters = clusters.filter(isMultiHopCluster);
  const multiHopTreeCount = fallbackMultiHopClusters.length;
  const multiHopWallets =
    ext.multiHopTrees != null
      ? extractBucketCount(ext.multiHopTrees)
      : report.nodes.filter(
          (n) =>
            asExtNode(n).grandparent != null ||
            hasRole(n, "hop2") ||
            hasRole(n, "multihop") ||
            hasRole(n, "sybil"),
        ).length;
  const multiHopPct =
    extractBucketPct(ext.multiHopTrees) ??
    fallbackMultiHopClusters.reduce((sum, c) => sum + safePct(c.totalPct), 0);

  const fallbackSyncClusters = clusters.filter((c) => String(c.kind) === "sync");
  const syncWavesCount =
    ext.syncWaves != null ? extractBucketCount(ext.syncWaves) : fallbackSyncClusters.length;
  const syncWavesPct =
    extractBucketPct(ext.syncWaves) ??
    fallbackSyncClusters.reduce((sum, c) => sum + safePct(c.totalPct), 0);
  const syncDelayedTotal = syncWavesCount + report.delayedBundlers.count;
  const syncDelayedPct = Math.min(100, safePct(report.delayedBundlers.pct) + safePct(syncWavesPct));

  // Deduplicated combined supply share of bridge-funded + fresh wallets.
  const bridgeFreshPct = useMemo(() => {
    const seen = new Set<string>([
      ...report.bridgeFunded.wallets,
      ...report.freshWallets.wallets,
    ]);
    if (seen.size === 0) return Math.max(report.bridgeFunded.pct, report.freshWallets.pct);
    const byAddr = new Map(report.nodes.map((n) => [n.address, safePct(n.pct)]));
    let total = 0;
    for (const addr of seen) total += byAddr.get(addr) ?? 0;
    return total > 0 ? Math.min(100, total) : Math.max(report.bridgeFunded.pct, report.freshWallets.pct);
  }, [report]);

  const cells: {
    label: string;
    value: string;
    sub: string;
    tone: string;
    title: string;
  }[] = [
    {
      label: "Cabal control",
      value: formatShare(cabalPct),
      sub: `${clusters.length} ${clusters.length === 1 ? "grp" : "grps"}`,
      tone:
        cabalPct >= 15
          ? "text-down"
          : cabalPct >= 6
            ? "text-accent"
            : cabalPct > 0
              ? "text-[#f59e0b]"
              : "text-up",
      title: `Combined supply held across coordinated clusters (${formatShare(cabalPct)})`,
    },
    {
      label: "Block-0",
      value: formatShare(report.block0Bundlers.pct),
      sub: `${report.block0Bundlers.count}w`,
      tone:
        report.block0Bundlers.pct >= 10
          ? "text-down"
          : report.block0Bundlers.count > 0
            ? "text-accent"
            : "text-white/75",
      title: `${report.block0Bundlers.count} wallets entered in the creation block (${formatShare(report.block0Bundlers.pct)})`,
    },
    {
      label: "2-Hop trees",
      value: multiHopPct > 0 ? formatShare(multiHopPct) : String(multiHopTreeCount),
      sub:
        multiHopTreeCount > 0 && multiHopWallets > 0
          ? `${multiHopTreeCount}t · ${multiHopWallets}w`
          : `${multiHopWallets}w`,
      tone:
        multiHopPct >= 10
          ? "text-down"
          : multiHopTreeCount > 0 || multiHopWallets > 0
            ? "text-[#f59e0b]"
            : "text-white/75",
      title: `${multiHopWallets} wallets across ${multiHopTreeCount} multi-hop funding trees (${formatShare(multiHopPct)})`,
    },
    {
      label: "Hidden splits",
      value: formatShare(report.hiddenSplits.pct),
      sub: `${report.hiddenSplits.count}w`,
      tone:
        report.hiddenSplits.pct >= 8
          ? "text-down"
          : report.hiddenSplits.count > 0
            ? "text-[#f59e0b]"
            : "text-white/75",
      title: `${report.hiddenSplits.count} wallets received tokens directly without buying (${formatShare(report.hiddenSplits.pct)})`,
    },
    {
      label: "Sync / Delayed",
      value: syncDelayedPct > 0 ? formatShare(syncDelayedPct) : String(syncDelayedTotal),
      sub: `${syncWavesCount}s · ${report.delayedBundlers.count}d`,
      tone: syncDelayedPct >= 10 ? "text-accent" : syncDelayedTotal > 0 ? "text-[#e5d8cf]" : "text-white/75",
      title: `${syncWavesCount} synchronized buy-wave wallets (${formatShare(syncWavesPct)}) and ${report.delayedBundlers.count} delayed bundlers (${formatShare(report.delayedBundlers.pct)})`,
    },
    {
      label: "Bridge / Fresh",
      value: formatShare(bridgeFreshPct),
      sub: `${report.bridgeFunded.count}b · ${report.freshWallets.count}f`,
      tone:
        report.bridgeFunded.pct >= 8
          ? "text-accent"
          : report.bridgeFunded.count > 0 || report.freshWallets.count > 0
            ? "text-[#e5d8cf]"
            : "text-white/75",
      title: `Bridge/CEX funded: ${report.bridgeFunded.count} (${formatShare(report.bridgeFunded.pct)}) · Fresh <24h: ${report.freshWallets.count} (${formatShare(report.freshWallets.pct)})`,
    },
  ];

  return (
    <dl className="grid grid-cols-2 gap-px border-b border-white/10 bg-white/[0.08] sm:grid-cols-3 xl:grid-cols-6">
      {cells.map((cell) => (
        <div key={cell.label} title={cell.title} className="bg-panel px-3 py-2">
          <dt className="truncate text-[12px] font-medium text-white/45">{cell.label}</dt>
          <dd className="mt-0.5 flex items-baseline justify-between gap-1.5 tabular-nums">
            <span className={`text-[14px] font-semibold ${cell.tone}`}>{cell.value}</span>
            <span className="truncate text-[12px] text-white/45">{cell.sub}</span>
          </dd>
        </div>
      ))}
    </dl>
  );
}

/** Sleek 1-line creator funding provenance strip. */
function CreatorProvenanceStrip({
  creatorFunder,
  launchSec,
  nowSec,
  hasNode,
  onInspect,
}: {
  creatorFunder: ExtCreatorFunder;
  launchSec: number | null;
  nowSec: number | null;
  hasNode: (address: string) => boolean;
  onInspect: (address: string) => void;
}) {
  const address = creatorFunder.funder ?? creatorFunder.address ?? null;
  const label = creatorFunder.funderLabel ?? creatorFunder.label ?? null;
  const kindText = formatFunderKind(creatorFunder.funderKind ?? creatorFunder.kind);
  const solText = formatSol(creatorFunder.fundedSol ?? creatorFunder.sol);
  const timing =
    typeof creatorFunder.preLaunchSec === "number" && creatorFunder.preLaunchSec >= 0
      ? `${age(creatorFunder.preLaunchSec)} pre-launch`
      : formatFundingTiming(creatorFunder.fundedAt, launchSec, nowSec);
  const gpAddress = creatorFunder.grandparent ?? null;
  const gpLabel = creatorFunder.grandparentLabel ?? null;
  const gpKind = formatFunderKind(creatorFunder.grandparentKind);

  const [copied, copy] = useCopy(address ?? "");

  if (!address && !label) return null;

  const isMapped = address ? hasNode(address) : false;

  return (
    <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 border-b border-white/10 bg-[#12080a] px-3 py-1.5 text-[12px] sm:px-3.5">
      <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 tabular-nums">
        <GitBranch size={13} weight="bold" aria-hidden className="shrink-0 text-accent" />
        <span className="text-white/55">Dev funded by</span>
        {label ? (
          <span title={address ?? undefined} className="font-semibold text-white">
            {label}
            {kindText && <span className="ml-1 font-normal text-white/45">· {kindText}</span>}
          </span>
        ) : address ? (
          isMapped ? (
            <button
              type="button"
              onClick={() => onInspect(address)}
              className="font-mono font-semibold text-white underline decoration-white/30 underline-offset-2 transition-colors hover:text-accent"
            >
              {short(address, 4)}
            </button>
          ) : (
            <span title={address} className="font-mono font-semibold text-white">
              {short(address, 4)}
            </span>
          )
        ) : null}

        {(gpLabel || gpAddress) && (
          <>
            <ArrowRight size={11} weight="bold" aria-hidden className="shrink-0 text-white/35" />
            <span className="text-white/50">via</span>
            <span title={gpAddress ?? undefined} className="font-semibold text-[#f59e0b]">
              {gpLabel ?? short(gpAddress!, 4)}
              {gpKind && <span className="ml-1 font-normal text-white/45">· {gpKind}</span>}
            </span>
          </>
        )}

        {solText && (
          <>
            <span aria-hidden className="text-white/25">·</span>
            <span className="font-mono text-white/85">{solText}</span>
          </>
        )}
        {timing && (
          <>
            <span aria-hidden className="text-white/25">·</span>
            <span className="text-white/55">{timing}</span>
          </>
        )}
      </div>

      {address && (
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={copy}
            aria-label={copied ? "Copied dev funder address" : `Copy dev funder ${address}`}
            title="Copy dev funder address"
            className={`inline-flex h-6 items-center gap-1 rounded px-1.5 font-mono text-[12px] transition-colors hover:bg-white/10 ${
              copied ? "text-accent" : "text-white/55 hover:text-white"
            }`}
          >
            {copied ? <Check size={12} weight="bold" /> : <Copy size={12} weight="bold" />}
            <span className="max-sm:hidden">{copied ? "Copied" : short(address, 3)}</span>
          </button>
          <button
            type="button"
            onClick={() => openWalletXRay(address)}
            aria-label={`X-Ray dev funder ${address}`}
            title="X-Ray wallet (Blood-first holdings & track)"
            className="grid size-6 place-items-center rounded text-white/55 transition-colors hover:bg-white/10 hover:text-accent"
          >
            <Scan size={12} weight="bold" aria-hidden />
          </button>
          <a
            href={elsewhere("address", address)}
            target="_blank"
            rel="noreferrer nofollow"
            aria-label={`Open dev funder ${address} in Blood Explorer`}
            title="View dev funder in Blood Explorer"
            className="grid size-6 place-items-center rounded text-white/55 transition-colors hover:bg-white/10 hover:text-white"
          >
            <ArrowUpRight size={13} weight="bold" />
          </a>
        </div>
      )}
    </div>
  );
}

/** Detailed Wallet / Hub Dossier with 2x2 telemetry, vertical 2-hop ancestry trail, and connected conspirators. */
function WalletDossier({
  node,
  locked,
  layout,
  report,
  creatorAddress,
  clusterEntry,
  launchSec,
  nowSec,
  onUnlock,
  onPick,
  onInspectAddress,
  onHoverAddress,
  onSelectCluster,
}: {
  node: ForensicsNode;
  locked: boolean;
  layout: GraphLayout;
  report: ForensicsReport;
  creatorAddress: string | null;
  clusterEntry: { cluster: ForensicsCluster; index: number } | null;
  launchSec: number | null;
  nowSec: number | null;
  onUnlock: () => void;
  onPick?: (wallet: string) => void;
  onInspectAddress: (address: string) => void;
  onHoverAddress: (address: string | null) => void;
  onSelectCluster: (clusterId: number) => void;
}) {
  const [copied, copy] = useCopy(node.address);
  const ext = asExtNode(node);
  const isHub = isHubNode(node);
  const tone = toneForNode(node);

  // Outgoing token transfer / split edges originating from this wallet/hub.
  const outgoingSplits = useMemo(() => {
    const results: { to: string; pct: number | null; label: string; targetNode: ForensicsNode | null }[] = [];
    const seen = new Set<string>();
    for (const rawEdge of report.edges) {
      const e = asExtEdge(rawEdge);
      if (e.from !== node.address || e.to === node.address) continue;
      if (String(e.kind) !== "transfer") continue;
      if (seen.has(e.to)) continue;
      seen.add(e.to);
      results.push({
        to: e.to,
        pct: typeof e.pct === "number" && e.pct > 0 ? e.pct : null,
        label: e.label,
        targetNode: layout.byAddress.get(e.to)?.node ?? null,
      });
    }
    return results.sort((a, b) => safePct(b.pct) - safePct(a.pct) || a.to.localeCompare(b.to));
  }, [report.edges, node.address, layout]);

  // Connected conspirators (peers in connected component or same cluster).
  const conspirators = useMemo(() => {
    const peerAddrs = new Set<string>();
    const component = layout.connected.get(node.address);
    if (component) {
      for (const addr of component) {
        if (addr !== node.address) peerAddrs.add(addr);
      }
    }
    if (clusterEntry) {
      for (const w of clusterEntry.cluster.wallets) {
        if (w !== node.address) peerAddrs.add(w);
      }
      if (clusterEntry.cluster.root && clusterEntry.cluster.root !== node.address) {
        peerAddrs.add(clusterEntry.cluster.root);
      }
    }

    const directEdgeLabel = new Map<string, string>();
    for (const edge of report.edges) {
      if (edge.from === node.address && peerAddrs.has(edge.to)) {
        directEdgeLabel.set(edge.to, edge.label);
      } else if (edge.to === node.address && peerAddrs.has(edge.from)) {
        directEdgeLabel.set(edge.from, edge.label);
      }
    }

    const items: { address: string; peer: ForensicsNode; linkLabel: string | null }[] = [];
    for (const addr of peerAddrs) {
      const placed = layout.byAddress.get(addr);
      if (!placed) continue;
      items.push({
        address: addr,
        peer: placed.node,
        linkLabel: directEdgeLabel.get(addr) ?? null,
      });
    }

    return items.sort((a, b) => {
      const aHub = isHubNode(a.peer) ? 1 : 0;
      const bHub = isHubNode(b.peer) ? 1 : 0;
      if (aHub !== bHub) return bHub - aHub;
      return safePct(b.peer.pct) - safePct(a.peer.pct) || a.address.localeCompare(b.address);
    });
  }, [layout, node.address, clusterEntry, report.edges]);

  const entryTimingValue =
    isHub && node.slotDelta === null
      ? "Funder hub"
      : node.slotDelta === 0
        ? "Block 0"
        : node.slotDelta !== null
          ? `+${node.slotDelta} slots`
          : node.buys === 0 && node.receivedPct > 0
            ? "No buys / split"
            : "-";

  const entryTimingTone =
    node.slotDelta === 0
      ? "text-accent"
      : hasRole(node, "delayed") || (node.buys === 0 && node.receivedPct > 0)
        ? "text-[#f59e0b]"
        : "text-white/85";

  const sellsCount = typeof ext.sells === "number" && Number.isFinite(ext.sells) ? ext.sells : null;
  const noRecentTx = node.buys === 0 && (sellsCount === null || sellsCount === 0);
  const activityMain = noRecentTx
    ? "No recent tx"
    : sellsCount !== null
      ? `${node.buys}b · ${sellsCount}s`
      : `${node.buys} ${node.buys === 1 ? "buy" : "buys"}`;
  const activitySub =
    node.receivedPct > 0 ? `Received ${formatShare(node.receivedPct)}` : null;

  const fundedSolText = formatSol(ext.fundedSol);
  const fundingTiming = formatFundingTiming(node.fundedAt, launchSec, nowSec);
  const fundingMain = fundedSolText ?? (node.funder || node.funderLabel ? "SOL funded" : "-");
  const fundingSub = fundingTiming ?? (hasRole(node, "fresh") ? "Fresh wallet" : null);

  return (
    <div className="flex flex-col pb-5">
      {/* Header: Address / Hub label, Copy, Explorer, Lock/Clear, Filter Trades CTA */}
      <div className="border-b border-white/10 px-3 py-2">
        <div className="flex items-center justify-between gap-1">
          <div className="flex min-w-0 items-center gap-0.5">
            <button
              type="button"
              onClick={copy}
              aria-label={copied ? "Copied address" : `Copy wallet address ${node.address}`}
              className={`flex h-7 min-w-0 items-center gap-1.5 rounded-[7px] px-1.5 transition-colors hover:bg-white/10 ${
                copied ? "text-accent" : "text-white"
              }`}
            >
              {isHub && ext.hubLabel ? (
                <span className="truncate text-[13px] font-semibold text-[#f59e0b]">
                  {ext.hubLabel}
                </span>
              ) : (
                <span className="font-mono text-[13.5px] font-semibold">
                  {short(node.address, 4)}
                </span>
              )}
              {copied ? (
                <Check size={13} weight="bold" className="shrink-0" />
              ) : (
                <Copy size={13} weight="bold" className="shrink-0 text-white/55" />
              )}
            </button>
            <Look at={node.address} />
          </div>

          {locked ? (
            <button
              type="button"
              onClick={onUnlock}
              aria-label="Clear locked wallet"
              title="Unlock wallet"
              className="grid size-7 shrink-0 place-items-center rounded-[7px] text-white/55 transition-colors hover:bg-white/10 hover:text-white"
            >
              <X size={14} weight="bold" />
            </button>
          ) : (
            <span className="shrink-0 text-[12px] text-white/35">Click to lock</span>
          )}
        </div>

        {isHub && ext.hubLabel && (
          <div className="mt-0.5 px-1.5 font-mono text-[12px] text-white/45">
            {short(node.address, 6)}
          </div>
        )}

        <div className="mt-1.5 flex items-baseline justify-between gap-2 text-[12px]">
          <span title={roleSummaryText(node)} className={`truncate font-medium ${tone.textClass}`}>
            {roleSummaryText(node)}
          </span>
          {clusterEntry && (
            <button
              type="button"
              onClick={() => onSelectCluster(clusterEntry.cluster.id)}
              className="shrink-0 font-mono text-[12px] text-white/60 underline decoration-white/25 underline-offset-2 transition-colors hover:text-white"
            >
              Cluster #{clusterEntry.index + 1}
            </button>
          )}
        </div>

        <div className="mt-2.5 flex items-center gap-1.5">
          {onPick && (
            <button
              type="button"
              onClick={() => onPick(node.address)}
              className="flex h-8 min-w-0 flex-1 items-center justify-center gap-1.5 rounded-[7px] bg-blood px-3 text-[12.5px] font-semibold text-white transition-colors hover:bg-[#b51a24]"
            >
              <Funnel size={13} weight="bold" />
              Filter trades
            </button>
          )}
          <button
            type="button"
            onClick={() => openWalletXRay(node.address)}
            aria-label={`X-Ray wallet ${node.address}`}
            title="X-Ray wallet (Blood-first holdings & track)"
            className={`inline-flex h-8 items-center justify-center gap-1.5 rounded-[7px] border border-white/15 bg-white/[0.04] px-2.5 text-[12.5px] font-semibold text-bone transition-colors hover:border-accent/60 hover:bg-[#2b070c] hover:text-white ${
              onPick ? "shrink-0" : "w-full"
            }`}
          >
            <Scan size={13} weight="bold" aria-hidden />
            <span>X-Ray</span>
          </button>
        </div>
      </div>

      {/* Telemetry 2x2 Hairline Grid */}
      <dl className="grid grid-cols-2 gap-px border-b border-white/10 bg-white/[0.08]">
        <div className="bg-panel px-3 py-1.5">
          <dt className="text-[12px] text-white/55">Supply share</dt>
          <dd className="mt-0.5 text-[13.5px] font-semibold tabular-nums text-white">
            {isHub && node.pct === 0 ? (
              <span className="text-[#f59e0b]">0% Hub</span>
            ) : (
              formatShare(node.pct)
            )}
          </dd>
        </div>

        <div className="bg-panel px-3 py-1.5">
          <dt className="text-[12px] text-white/55">Entry timing</dt>
          <dd className={`mt-0.5 truncate text-[12.5px] font-semibold tabular-nums ${entryTimingTone}`}>
            {entryTimingValue}
          </dd>
        </div>

        <div className="bg-panel px-3 py-1.5">
          <dt className="text-[12px] text-white/55">Activity</dt>
          <dd className="mt-0.5 tabular-nums">
            <div className={`text-[12.5px] font-semibold ${noRecentTx ? "text-white/55" : "text-white/90"}`}>
              {activityMain}
            </div>
            {activitySub && (
              <div className="truncate text-[12px] text-[#f59e0b]">{activitySub}</div>
            )}
          </dd>
        </div>

        <div className="bg-panel px-3 py-1.5">
          <dt className="text-[12px] text-white/55">Funding</dt>
          <dd className="mt-0.5 tabular-nums">
            <div className="truncate text-[12.5px] font-semibold text-white/90">{fundingMain}</div>
            {fundingSub && (
              <div className="truncate text-[12px] text-white/60">{fundingSub}</div>
            )}
          </dd>
        </div>
      </dl>

      {/* Visual On-Chain Funding Trail (2-Hop Ancestry Chain) */}
      <section aria-label="On-chain funding trail" className="border-b border-white/10 px-3 py-2.5">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-[12px] font-semibold uppercase tracking-[0.06em] text-white/45">
            On-chain funding trail
          </h3>
          {(ext.grandparent || ext.grandparentLabel) && (
            <span className="font-mono text-[12px] font-semibold text-[#f59e0b]">2-HOP</span>
          )}
        </div>

        <ol className="relative mt-2.5 space-y-3 pl-4 before:absolute before:bottom-2 before:left-[5px] before:top-2 before:w-px before:bg-white/15">
          {/* Step 1: Grandparent (2-Hop Origin) */}
          {(ext.grandparent || ext.grandparentLabel) && (
            <TrailStep
              markerClass="bg-[#f59e0b] rotate-45 rounded-[1px]"
              eyebrow="2-hop origin"
              kindTag={formatFunderKind(ext.grandparentKind)}
            >
              <TrailAddressLine
                address={ext.grandparent ?? null}
                label={ext.grandparentLabel ?? null}
                mapped={ext.grandparent ? layout.byAddress.has(ext.grandparent) : false}
                onInspect={onInspectAddress}
                onHover={onHoverAddress}
              />
              <TrailMetaLine
                sol={formatSol(ext.grandparentSol)}
                timing={formatFundingTiming(ext.grandparentAt, launchSec, nowSec)}
              />
            </TrailStep>
          )}

          {/* Step 2: Direct Funder */}
          {(node.funder || node.funderLabel) && (
            <TrailStep
              markerClass="bg-[#f59e0b] rounded-full"
              eyebrow="Direct funder"
              kindTag={formatFunderKind(node.funderKind)}
            >
              <TrailAddressLine
                address={node.funder}
                label={node.funderLabel}
                mapped={node.funder ? layout.byAddress.has(node.funder) : false}
                onInspect={onInspectAddress}
                onHover={onHoverAddress}
              />
              <TrailMetaLine sol={fundedSolText} timing={fundingTiming} />
            </TrailStep>
          )}

          {/* Step 3: Current Wallet / Hub */}
          <TrailStep
            markerClass={`${tone.dotClass} rounded-full ring-2 ring-white/30`}
            eyebrow={isHub ? "Funder hub" : "This wallet"}
            kindTag={isHub && node.pct === 0 ? "HUB" : formatShare(node.pct)}
          >
            <div className="flex items-center justify-between gap-2 text-[12px]">
              <span className="truncate font-mono font-semibold text-white">
                {isHub && ext.hubLabel ? ext.hubLabel : short(node.address, 4)}
              </span>
              <span className={`truncate text-[12px] ${tone.textClass}`}>
                {topRoleText(node)}
              </span>
            </div>
            {!node.funder && !node.funderLabel && !ext.grandparent && outgoingSplits.length === 0 && (
              <p className="mt-0.5 text-[12px] text-white/40">
                No upstream funder or outgoing SPL split indexed
              </p>
            )}
          </TrailStep>

          {/* Step 4: Outgoing SPL Splits */}
          {outgoingSplits.length > 0 && (
            <TrailStep
              markerClass="bg-[#ef4444] rounded-full"
              eyebrow="Dispersed tokens to"
              kindTag={`${outgoingSplits.length}w`}
            >
              <ul className="mt-1 space-y-1">
                {outgoingSplits.slice(0, 6).map((split) => (
                  <li
                    key={split.to}
                    className="flex items-center justify-between gap-2 text-[12px] tabular-nums"
                  >
                    <button
                      type="button"
                      onPointerEnter={() => onHoverAddress(split.to)}
                      onPointerLeave={() => onHoverAddress(null)}
                      onClick={() => onInspectAddress(split.to)}
                      className="min-w-0 truncate font-mono text-white/80 underline decoration-white/25 underline-offset-2 transition-colors hover:text-white"
                    >
                      {short(split.to, 4)}
                    </button>
                    <span className="shrink-0 font-semibold text-accent">
                      {split.pct != null ? formatShare(split.pct) : split.label || "Split"}
                    </span>
                  </li>
                ))}
                {outgoingSplits.length > 6 && (
                  <li className="text-[12px] text-white/40">
                    +{outgoingSplits.length - 6} more recipients
                  </li>
                )}
              </ul>
            </TrailStep>
          )}
        </ol>
      </section>

      {/* Linked Conspirators (Connected Peers) */}
      <section aria-label="Linked conspirators" className="px-3.5 py-3">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-[12px] font-semibold uppercase tracking-[0.06em] text-white/45">
            Linked conspirators
          </h3>
          <span className="font-mono text-[12px] tabular-nums text-white/45">
            {conspirators.length}
          </span>
        </div>

        {conspirators.length > 0 ? (
          <ul className="mt-2 divide-y divide-white/[0.06] border-t border-white/[0.06]">
            {conspirators.slice(0, 12).map(({ address, peer, linkLabel }) => {
              const peerTone = toneForNode(peer);
              const peerExt = asExtNode(peer);
              const peerIsHub = isHubNode(peer);
              return (
                <li key={address} className="flex items-center gap-1 transition-colors hover:bg-white/[0.04]">
                  <button
                    type="button"
                    onPointerEnter={() => onHoverAddress(address)}
                    onPointerLeave={() => onHoverAddress(null)}
                    onClick={() => onInspectAddress(address)}
                    className="flex min-w-0 flex-1 items-center justify-between gap-2 py-1.5 text-left"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5 text-[12px]">
                        <span
                          aria-hidden
                          className={`size-1.5 shrink-0 ${
                            peerIsHub ? "rotate-45 bg-[#f59e0b]" : `rounded-full ${peerTone.dotClass}`
                          }`}
                        />
                        <span className="truncate font-mono font-medium text-white/90">
                          {peerIsHub && peerExt.hubLabel ? peerExt.hubLabel : short(address, 4)}
                        </span>
                      </div>
                      <div className="mt-0.5 truncate pl-3 text-[12px] text-white/45">
                        {linkLabel || topRoleText(peer)}
                      </div>
                    </div>
                    <span className="shrink-0 font-mono text-[12px] font-semibold tabular-nums text-white/85">
                      {peerIsHub && peer.pct === 0 ? "Hub" : formatShare(peer.pct)}
                    </span>
                  </button>
                  <button
                    type="button"
                    onClick={() => openWalletXRay(address)}
                    aria-label={`X-Ray wallet ${address}`}
                    title="X-Ray wallet (Blood-first holdings & track)"
                    className="grid size-6 shrink-0 place-items-center rounded text-white/40 transition-colors hover:bg-white/10 hover:text-accent"
                  >
                    <Scan size={11} weight="bold" aria-hidden />
                  </button>
                </li>
              );
            })}
            {conspirators.length > 12 && (
              <li className="pt-1.5 text-[12px] text-white/40">
                +{conspirators.length - 12} more linked wallets on map
              </li>
            )}
          </ul>
        ) : (
          <p className="mt-2 text-[12px] leading-relaxed text-white/40">
            No directly linked wallets in this component.
          </p>
        )}

        {clusterEntry && (
          <div className="mt-2.5 border-t border-white/[0.06] pt-2 text-[12px] text-white/50">
            <span>{clusterKindTitle(clusterEntry.cluster, creatorAddress)}</span>
            <span className="mx-1.5 text-white/25">·</span>
            <span className="tabular-nums text-white/75">
              {formatShare(clusterEntry.cluster.totalPct)} combined
            </span>
          </div>
        )}
      </section>
    </div>
  );
}

/** Single vertical timeline step in the On-Chain Funding Trail. */
function TrailStep({
  markerClass,
  eyebrow,
  kindTag,
  children,
}: {
  markerClass: string;
  eyebrow: string;
  kindTag: string | null;
  children: ReactNode;
}) {
  return (
    <li className="relative">
      <span
        aria-hidden
        className={`absolute -left-[14px] top-1 size-[7px] ${markerClass}`}
      />
      <div className="flex items-baseline justify-between gap-2 text-[12px]">
        <span className="text-white/45">{eyebrow}</span>
        {kindTag && (
          <span className="shrink-0 font-mono text-[12px] font-semibold uppercase tracking-wide text-white/60">
            {kindTag}
          </span>
        )}
      </div>
      <div className="mt-0.5">{children}</div>
    </li>
  );
}

/** Copyable + explorer-linked address or label inside a funding trail step. */
function TrailAddressLine({
  address,
  label,
  mapped,
  onInspect,
  onHover,
}: {
  address: string | null;
  label: string | null;
  mapped: boolean;
  onInspect: (address: string) => void;
  onHover: (address: string | null) => void;
}) {
  const [copied, copy] = useCopy(address ?? "");

  return (
    <div className="flex items-center justify-between gap-1.5 text-[12px]">
      <div className="min-w-0 flex-1 truncate">
        {address && mapped ? (
          <button
            type="button"
            onPointerEnter={() => onHover(address)}
            onPointerLeave={() => onHover(null)}
            onClick={() => onInspect(address)}
            className="truncate font-semibold text-white underline decoration-white/25 underline-offset-2 transition-colors hover:text-[#f59e0b]"
          >
            {label ?? short(address, 4)}
          </button>
        ) : label ? (
          <span title={address ?? undefined} className="font-semibold text-white/90">
            {label}
          </span>
        ) : address ? (
          <span title={address} className="font-mono font-medium text-white/85">
            {short(address, 4)}
          </span>
        ) : null}
      </div>

      {address && (
        <div className="flex shrink-0 items-center gap-0.5">
          <button
            type="button"
            onClick={copy}
            aria-label={copied ? "Copied address" : `Copy ${address}`}
            title="Copy address"
            className={`grid size-5 place-items-center rounded transition-colors hover:bg-white/10 ${
              copied ? "text-accent" : "text-white/45 hover:text-white"
            }`}
          >
            {copied ? <Check size={11} weight="bold" /> : <Copy size={11} weight="bold" />}
          </button>
          <button
            type="button"
            onClick={() => openWalletXRay(address)}
            aria-label={`X-Ray wallet ${address}`}
            title="X-Ray wallet (Blood-first holdings & track)"
            className="grid size-5 place-items-center rounded text-white/45 transition-colors hover:bg-white/10 hover:text-accent"
          >
            <Scan size={11} weight="bold" aria-hidden />
          </button>
          <a
            href={elsewhere("address", address)}
            target="_blank"
            rel="noreferrer nofollow"
            aria-label={`View ${address} in Blood Explorer`}
            title="View in Blood Explorer"
            className="grid size-5 place-items-center rounded text-white/45 transition-colors hover:bg-white/10 hover:text-white"
          >
            <ArrowUpRight size={11} weight="bold" />
          </a>
        </div>
      )}
    </div>
  );
}

/** Concise SOL + timing metadata line inside a funding trail step. */
function TrailMetaLine({ sol, timing }: { sol: string | null; timing: string | null }) {
  if (!sol && !timing) return null;
  return (
    <div className="mt-0.5 truncate text-[12px] tabular-nums text-white/50">
      {sol && <span className="font-mono text-white/75">{sol}</span>}
      {sol && timing && <span className="mx-1.5 text-white/25">·</span>}
      {timing && <span>{timing}</span>}
    </div>
  );
}

/** Ranked Conspiracy Clusters + Top Suspicious Unclustered Holders when no single wallet is locked. */
function ConspiracyListPane({
  clusters,
  unclusteredSuspects,
  cabalPct,
  creatorAddress,
  layout,
  selectedClusterId,
  hoveredClusterId,
  launchSec,
  nowSec,
  onHoverCluster,
  onSelectCluster,
  onHoverWallet,
  onSelectWallet,
  onPick,
}: {
  clusters: ForensicsCluster[];
  unclusteredSuspects: ForensicsNode[];
  cabalPct: number;
  creatorAddress: string | null;
  layout: GraphLayout;
  selectedClusterId: number | null;
  hoveredClusterId: number | null;
  launchSec: number | null;
  nowSec: number | null;
  onHoverCluster: (id: number | null) => void;
  onSelectCluster: (id: number | null) => void;
  onHoverWallet: (wallet: string | null) => void;
  onSelectWallet: (wallet: string) => void;
  onPick?: (wallet: string) => void;
}) {
  const maxClusterPct = Math.max(clusters[0]?.totalPct ?? 1, 1);

  return (
    <div className="flex flex-col">
      {/* Conspiracy Clusters Section */}
      <div>
        <div className="flex items-center justify-between gap-2 border-b border-white/[0.08] px-3.5 py-2 text-[12px]">
          <h3 className="font-semibold text-white">Conspiracy clusters</h3>
          <span className="tabular-nums text-white/50">
            {clusters.length} · {formatShare(cabalPct)}
          </span>
        </div>

        {clusters.length > 0 ? (
          <ul>
            {clusters.map((cluster, idx) => {
              const isSelected = selectedClusterId === cluster.id;
              const isHovered = hoveredClusterId === cluster.id;
              const tone = toneForCluster(cluster);
              const twoHop = isMultiHopCluster(cluster);
              const kindTitle = clusterKindTitle(cluster, creatorAddress);
              const evidence = buildClusterEvidence(cluster);
              const rootLine = buildClusterRootLine(cluster);
              const barWidth = clamp((safePct(cluster.totalPct) / maxClusterPct) * 100, 4, 100);

              return (
                <li key={cluster.id} className="border-b border-white/[0.06]">
                  <button
                    type="button"
                    aria-expanded={isSelected}
                    onPointerEnter={() => onHoverCluster(cluster.id)}
                    onPointerLeave={() => onHoverCluster(null)}
                    onClick={() => onSelectCluster(cluster.id)}
                    className={`relative block w-full px-3.5 py-2.5 text-left transition-colors ${
                      isSelected
                        ? "bg-white/[0.07]"
                        : isHovered
                          ? "bg-white/[0.04]"
                          : "hover:bg-white/[0.04]"
                    }`}
                  >
                    {isSelected && (
                      <span
                        aria-hidden
                        className="absolute inset-y-0 left-0 w-[2px]"
                        style={{ backgroundColor: tone.stroke }}
                      />
                    )}

                    {/* Line 1: Index + Kind title + bare 2-HOP indicator + total % */}
                    <div className="flex items-baseline justify-between gap-2 text-[12.5px]">
                      <div className="flex min-w-0 items-baseline gap-1.5">
                        <span className="shrink-0 text-white/45">
                          {isSelected ? (
                            <CaretDown size={10} weight="bold" className="inline -translate-y-px" />
                          ) : (
                            <CaretRight size={10} weight="bold" className="inline -translate-y-px" />
                          )}
                        </span>
                        <span className="shrink-0 font-mono text-[12px] text-white/55">
                          #{idx + 1}
                        </span>
                        <span className={`truncate font-semibold ${tone.textClass}`}>
                          {kindTitle}
                        </span>
                        {twoHop && (
                          <span className="shrink-0 font-mono text-[12px] font-semibold uppercase tracking-wider text-[#f59e0b]">
                            2-HOP
                          </span>
                        )}
                      </div>
                      <span className="shrink-0 font-semibold tabular-nums text-white">
                        {formatShare(cluster.totalPct)}
                      </span>
                    </div>

                    {/* Line 2: Evidence metrics */}
                    <div className="mt-1 truncate pl-4 text-[12px] tabular-nums text-white/60">
                      {evidence}
                    </div>

                    {/* Line 3: Root funder provenance */}
                    {rootLine && (
                      <div className="mt-0.5 truncate pl-4 font-mono text-[12px] text-white/45">
                        {rootLine}
                      </div>
                    )}

                    {/* Proportional hairline supply bar */}
                    <span aria-hidden className="mt-2 block h-[2px] w-full bg-white/[0.06]">
                      <span
                        className="block h-full transition-[width] duration-300"
                        style={{ width: `${barWidth}%`, backgroundColor: tone.stroke }}
                      />
                    </span>
                  </button>

                  {/* Expanded cluster members list */}
                  {isSelected && cluster.wallets.length > 0 && (
                    <div className="border-t border-white/[0.05] bg-ink/60 px-3.5 py-1.5">
                      <ul className="divide-y divide-white/[0.05]">
                        {cluster.wallets.map((wallet) => {
                          const member = layout.byAddress.get(wallet)?.node ?? null;
                          const memberExt = member ? asExtNode(member) : null;
                          const sol = formatSol(memberExt?.fundedSol);
                          return (
                            <li
                              key={wallet}
                              className="flex min-h-8 items-center justify-between gap-2 py-1 text-[12px]"
                            >
                              <button
                                type="button"
                                onPointerEnter={() => onHoverWallet(wallet)}
                                onPointerLeave={() => onHoverWallet(null)}
                                onClick={() => onSelectWallet(wallet)}
                                className="min-w-0 flex-1 text-left transition-colors hover:text-white"
                              >
                                <div className="flex items-center gap-1.5">
                                  <span className="truncate font-mono text-white/85 hover:underline">
                                    {short(wallet, 4)}
                                  </span>
                                  {member && (
                                    <span
                                      className={`truncate text-[12px] ${toneForNode(member).textClass}`}
                                    >
                                      {topRoleText(member)}
                                    </span>
                                  )}
                                </div>
                                {sol && (
                                  <div className="truncate font-mono text-[12px] text-white/45">
                                    {sol}
                                  </div>
                                )}
                              </button>

                              <div className="flex shrink-0 items-center gap-1">
                                <span className="mr-0.5 font-mono font-semibold tabular-nums text-white/80">
                                  {member ? formatShare(member.pct) : "-"}
                                </span>
                                <button
                                  type="button"
                                  onClick={() => openWalletXRay(wallet)}
                                  aria-label={`X-Ray wallet ${wallet}`}
                                  title="X-Ray wallet (Blood-first holdings & track)"
                                  className="grid size-6 place-items-center rounded text-white/45 transition-colors hover:bg-white/10 hover:text-accent"
                                >
                                  <Scan size={11} weight="bold" aria-hidden />
                                </button>
                                {onPick && (
                                  <button
                                    type="button"
                                    onClick={() => onPick(wallet)}
                                    aria-label={`Filter trades for ${wallet}`}
                                    title="Filter trades"
                                    className="grid size-6 place-items-center rounded text-white/45 transition-colors hover:bg-white/10 hover:text-accent"
                                  >
                                    <Funnel size={11} weight="bold" />
                                  </button>
                                )}
                              </div>
                            </li>
                          );
                        })}
                      </ul>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        ) : (
          <p className="border-b border-white/[0.06] px-3.5 py-4 text-[12.5px] leading-relaxed text-white/45">
            No coordinated wallet clusters detected among analyzed holders.
          </p>
        )}
      </div>

      {/* Top Unclustered Holders (honest section title: Flagged unclustered vs Top organic holders) */}
      {unclusteredSuspects.length > 0 && (
        <div>
          <div className="flex items-center justify-between gap-2 border-b border-white/[0.08] px-3.5 py-2 text-[12px]">
            <h3 className="font-semibold text-white">
              {unclusteredSuspects.some((w) => w.roles.length > 0)
                ? "Unclustered holders"
                : "Top organic holders"}
            </h3>
            <span className="tabular-nums text-white/55">{unclusteredSuspects.length}</span>
          </div>

          <ul className="divide-y divide-white/[0.06]">
            {unclusteredSuspects.map((wallet) => {
              const ext = asExtNode(wallet);
              const tone = toneForNode(wallet);
              const sol = formatSol(ext.fundedSol);
              const funderSrc = wallet.funderLabel ?? (wallet.funder ? short(wallet.funder, 3) : null);
              const timing = formatFundingTiming(wallet.fundedAt, launchSec, nowSec);
              const sells = typeof ext.sells === "number" ? ext.sells : null;

              const intelParts: string[] = [];
              if (funderSrc) intelParts.push(`via ${funderSrc}`);
              if (sol) intelParts.push(sol);
              if (wallet.slotDelta === 0) {
                intelParts.push("Block 0");
              } else if (wallet.slotDelta !== null && wallet.slotDelta <= 250) {
                intelParts.push(`+${wallet.slotDelta} slots`);
              } else if (wallet.slotDelta !== null && wallet.slotDelta > 250) {
                intelParts.push(`+${age(wallet.slotDelta * 0.4)}`);
              }
              if (sells !== null && (wallet.buys > 0 || sells > 0)) {
                intelParts.push(`${wallet.buys}b/${sells}s`);
              } else if (wallet.buys > 0) {
                intelParts.push(`${wallet.buys} buys`);
              } else if (wallet.receivedPct > 0) {
                intelParts.push(`split ${formatShare(wallet.receivedPct)}`);
              } else if (timing) {
                intelParts.push(timing);
              }

              return (
                <li key={wallet.address} className="flex items-center gap-1 pr-2 transition-colors hover:bg-white/[0.04]">
                  <button
                    type="button"
                    onPointerEnter={() => onHoverWallet(wallet.address)}
                    onPointerLeave={() => onHoverWallet(null)}
                    onClick={() => onSelectWallet(wallet.address)}
                    className="block min-w-0 flex-1 py-2 pl-3.5 pr-1 text-left"
                  >
                    <div className="flex items-baseline justify-between gap-2 text-[12px]">
                      <div className="flex min-w-0 items-center gap-1.5">
                        <span aria-hidden className={`size-1.5 shrink-0 rounded-full ${tone.dotClass}`} />
                        <span className="truncate font-mono font-medium text-white/90">
                          {short(wallet.address, 4)}
                        </span>
                        <span className={`truncate text-[12px] ${tone.textClass}`}>
                          {topRoleText(wallet)}
                        </span>
                      </div>
                      <span className="shrink-0 font-mono font-semibold tabular-nums text-white">
                        {formatShare(wallet.pct)}
                      </span>
                    </div>
                    {intelParts.length > 0 && (
                      <div className="mt-0.5 truncate pl-3 text-[12px] tabular-nums text-white/45">
                        {intelParts.join(" · ")}
                      </div>
                    )}
                  </button>
                  <button
                    type="button"
                    onClick={() => openWalletXRay(wallet.address)}
                    aria-label={`X-Ray wallet ${wallet.address}`}
                    title="X-Ray wallet (Blood-first holdings & track)"
                    className="grid size-6 shrink-0 place-items-center rounded text-white/40 transition-colors hover:bg-white/10 hover:text-accent"
                  >
                    <Scan size={11} weight="bold" aria-hidden />
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </div>
  );
}

/** Bare SVG dot backdrop used for loading and empty states. */
function DotField({
  patternId,
  width,
  height,
}: {
  patternId: string;
  width: number;
  height: number;
}) {
  return (
    <svg
      aria-hidden
      viewBox={`0 0 ${width} ${height}`}
      preserveAspectRatio="xMidYMid slice"
      className="pointer-events-none absolute inset-0 size-full"
    >
      <defs>
        <pattern id={patternId} width={18} height={18} patternUnits="userSpaceOnUse">
          <circle cx={1} cy={1} r={0.9} fill="rgba(255, 255, 255, 0.06)" />
        </pattern>
      </defs>
      <rect width={width} height={height} fill={`url(#${patternId})`} />
    </svg>
  );
}
