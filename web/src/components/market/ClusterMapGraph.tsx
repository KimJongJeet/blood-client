"use client";

import type { JSX } from "react";
import { useEffect, useId, useMemo, useRef } from "react";
import type {
  ForensicsCluster,
  ForensicsEdge,
  ForensicsNode,
  ForensicsReport,
} from "@/lib/forensics-read";
import { short } from "@/lib/format";

export type GraphFilterId = "all" | "bundlers" | "clusters" | "hop2" | "hidden" | "bridge";
export type ToneId = "crimson" | "amber" | "bone" | "steel" | "neutral";

export interface PlacedGraphNode {
  node: ForensicsNode;
  x: number;
  y: number;
  r: number;
  tone: ToneId;
  isCreator: boolean;
  isHub: boolean;
  shortTag: string | null;
}

export interface ClusterHull {
  cluster: ForensicsCluster;
  cx: number;
  cy: number;
  r: number;
  tone: ToneId;
  index: number;
}

export interface GraphLayout {
  nodes: PlacedGraphNode[];
  byAddress: Map<string, PlacedGraphNode>;
  hulls: ClusterHull[];
  edges: ForensicsEdge[];
  connected: Map<string, Set<string>>;
  fitBox: { x: number; y: number; w: number; h: number };
}

export interface ClusterMapGraphProps {
  layout: GraphLayout;
  compact: boolean;
  width: number;
  height: number;
  highlightedSet: Set<string> | null;
  activeAddress: string | null;
  selectedAddress: string | null;
  activeClusterId: number | null;
  focusClusterId?: number | null;
  zoom: number;
  pan: { x: number; y: number };
  onPanChange?: (pan: { x: number; y: number }) => void;
  onZoomChange?: (zoom: number) => void;
  onHoverNode?: (address: string | null) => void;
  onSelectNode?: (address: string | null) => void;
  onSelectCluster?: (clusterId: number | null) => void;
  onCompactClick?: () => void;
}

// Defensive compatibility extensions so this module compiles cleanly against both
// legacy and extended `forensics-read.ts` schemas.
type NodeExt = ForensicsNode & {
  isHub?: boolean;
  hubLabel?: string | null;
  grandparent?: string | null;
  grandparentLabel?: string | null;
  fundedSol?: number | null;
  sells?: number | null;
};

type EdgeExt = ForensicsEdge & {
  sol?: number | null;
  pct?: number | null;
  directed?: boolean;
};

type ClusterExt = ForensicsCluster & {
  rootLabel?: string | null;
  evidence?: string | null;
  hopDepth?: number | null;
};

interface ToneVisual {
  stroke: string;
  activeStroke: string;
  hullFill: string;
  tagFill: string;
  gradInner: string;
  gradMid: string;
  gradRim: string;
}

const GOLDEN_ANGLE = 2.399963229728653;
const RELAXATION_PASSES = 48;
const MIN_ZOOM = 0.7;
const MAX_ZOOM = 3.2;

const TONE_VISUALS: Record<ToneId, ToneVisual> = {
  crimson: {
    stroke: "#ef4444",
    activeStroke: "#ff6f68",
    hullFill: "#d3202b",
    tagFill: "#ff9b95",
    gradInner: "#420f16",
    gradMid: "#1e070a",
    gradRim: "#5c131d",
  },
  amber: {
    stroke: "#f59e0b",
    activeStroke: "#fbbf24",
    hullFill: "#d97706",
    tagFill: "#fcd34d",
    gradInner: "#3d2508",
    gradMid: "#1c1104",
    gradRim: "#563209",
  },
  bone: {
    stroke: "#e5d8cf",
    activeStroke: "#f7f4f3",
    hullFill: "#e5d8cf",
    tagFill: "#f7f4f3",
    gradInner: "#2c2725",
    gradMid: "#141211",
    gradRim: "#3e3733",
  },
  steel: {
    stroke: "#94a3b8",
    activeStroke: "#cbd5e1",
    hullFill: "#64748b",
    tagFill: "#cbd5e1",
    gradInner: "#232a35",
    gradMid: "#10141a",
    gradRim: "#313b4a",
  },
  neutral: {
    stroke: "rgba(255, 255, 255, 0.34)",
    activeStroke: "rgba(255, 255, 255, 0.85)",
    hullFill: "#ffffff",
    tagFill: "rgba(247, 244, 243, 0.85)",
    gradInner: "rgba(255, 255, 255, 0.12)",
    gradMid: "rgba(255, 255, 255, 0.03)",
    gradRim: "rgba(255, 255, 255, 0.095)",
  },
};

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function safePct(value: number): number {
  return Number.isFinite(value) && value > 0 ? Math.min(100, value) : 0;
}

function hasRole(node: ForensicsNode, role: string): boolean {
  return (node.roles as readonly string[]).includes(role);
}

function isHubNode(node: ForensicsNode): boolean {
  const ext = node as NodeExt;
  if (typeof ext.isHub === "boolean") return ext.isHub;
  return Boolean(ext.hubLabel) && safePct(node.pct) === 0;
}

function hashString(input: string): number {
  let h = 2166136261;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/** Crisp supply-share formatter for bubbles, cluster headers, and tooltips. */
export function formatShare(pct: number): string {
  const n = safePct(pct);
  if (n === 0) return "0%";
  if (n < 0.1) return "<0.1%";
  if (n >= 99.95) return "100%";
  if (n >= 1) return `${n.toFixed(1)}%`;
  return `${n.toFixed(2)}%`;
}

function formatBubblePct(pct: number, compact: boolean, visualR: number): string {
  const n = safePct(pct);
  if (n === 0) return "0%";
  if (n < 0.1) return "<.1%";
  if (n >= 99.95) return "100%";
  if (n >= 10 && compact && visualR < 15) return `${Math.round(n)}%`;
  return `${n.toFixed(1)}%`;
}

function formatCompactSol(sol: number): string {
  if (sol >= 100) return `${Math.round(sol)} SOL`;
  if (sol >= 10) return `${sol.toFixed(1)} SOL`;
  if (sol >= 0.1) return `${sol.toFixed(2).replace(/0$/, "")} SOL`;
  return `${sol.toFixed(2)} SOL`;
}

function abbreviateHubLabel(rawLabel: string | null | undefined): string | null {
  if (!rawLabel) return null;
  const lower = rawLabel.toLowerCase();
  if (lower.includes("creator") || lower.includes("maker") || lower === "dev") return "DEV";
  if (lower.includes("fixedfloat")) return "FF";
  if (lower.includes("binance")) return "BIN";
  if (lower.includes("changenow")) return "CNOW";
  if (lower.includes("okx")) return "OKX";
  if (lower.includes("bybit")) return "BYB";
  if (lower.includes("coinbase")) return "CB";
  if (lower.includes("kucoin")) return "KUC";
  if (lower.includes("gate")) return "GATE";
  if (lower.includes("mexc")) return "MEXC";
  if (lower.includes("kraken")) return "KRK";
  if (lower.includes("bitget")) return "BGT";
  if (lower.includes("htx")) return "HTX";
  if (lower.includes("crypto.com")) return "CDC";
  if (lower.includes("relay")) return "RLY";
  if (lower.includes("mayan")) return "MYN";
  if (lower.includes("debridge")) return "DBR";
  if (lower.includes("wormhole")) return "WRM";
  if (lower.includes("allbridge")) return "ALB";
  if (lower.includes("privacy") || lower.includes("elusiv") || lower.includes("mixer")) return "MIX";
  if (lower.includes("trojan")) return "TRJN";
  if (lower.includes("photon")) return "PHTN";
  if (lower.includes("axiom")) return "AXM";
  if (lower.includes("bullx")) return "BLX";
  if (lower.includes("gmgn")) return "GMGN";
  if (lower.includes("bonkbot")) return "BONK";
  if (lower.includes("maestro")) return "MSTR";
  if (lower.includes("jito")) return "JITO";
  if (lower.includes("mother") || lower.includes("grandparent") || lower.includes("root")) return "MOM";
  if (lower.includes("2-hop") || lower.includes("2 hop") || lower === "2h") return "2H";
  if (lower.includes("distrib")) return "DIST";
  const cleaned = rawLabel.replace(/[^a-zA-Z0-9]/g, "").toUpperCase();
  if (cleaned.length >= 2) return cleaned.slice(0, 4);
  return null;
}

function resolveShortTag(node: ForensicsNode, isHub: boolean): string | null {
  const ext = node as NodeExt;
  const fKind: string | null = node.funderKind;
  if (isHub) {
    const fromLabel = abbreviateHubLabel(ext.hubLabel ?? node.funderLabel ?? ext.grandparentLabel);
    if (fromLabel) return fromLabel;
    if (hasRole(node, "creator")) return "DEV";
    if (fKind === "mixer") return "MIX";
    if (fKind === "cex") return "CEX";
    if (fKind === "bot") return "BOT";
    if (fKind === "bridge") return "BRG";
    if (hasRole(node, "distributor")) return "DIST";
    if (hasRole(node, "hop2")) return "2H";
    return "MOM";
  }

  if (hasRole(node, "creator")) return "DEV";
  if (hasRole(node, "bundler")) return "B0";
  if (hasRole(node, "delayed")) return "DLY";
  if (hasRole(node, "hidden")) return "SPL";
  if (hasRole(node, "hop2")) return "2H";
  if (fKind === "mixer") return "MIX";
  if (hasRole(node, "sync")) return "SYN";
  if (hasRole(node, "bridge")) return "BRG";
  if (fKind === "bot") return "BOT";
  if (hasRole(node, "distributor")) return "DIST";
  return null;
}

function resolveClusterTone(kind: string): ToneId {
  if (kind === "bundle") return "crimson";
  if (kind === "transfer" || kind === "funder" || kind === "hop2") return "amber";
  if (kind === "bridge" || kind === "sync") return "bone";
  return "amber";
}

function resolveNodeTone(
  node: ForensicsNode,
  isHub: boolean,
  clusterKind: string | null,
): ToneId {
  const ext = node as NodeExt;
  const fKind: string | null = node.funderKind;
  if (hasRole(node, "creator") || hasRole(node, "bundler") || hasRole(node, "delayed")) {
    return "crimson";
  }
  if (isHub) {
    if (fKind === "cex" || fKind === "bot") return "steel";
    if (fKind === "bridge" || fKind === "mixer") return "bone";
    return "amber";
  }
  if (
    hasRole(node, "hop2") ||
    hasRole(node, "hidden") ||
    hasRole(node, "distributor")
  ) {
    return "amber";
  }
  if (hasRole(node, "bridge") || hasRole(node, "sync") || fKind === "mixer") {
    return "bone";
  }
  if (node.clusterId !== null || hasRole(node, "cluster")) {
    if (clusterKind === "bundle") return "crimson";
    if (clusterKind === "bridge" || clusterKind === "sync") return "bone";
    return "amber";
  }
  if (hasRole(node, "fresh") || fKind === "bridge") {
    return "bone";
  }
  if (fKind === "cex" || fKind === "bot") {
    return "steel";
  }
  return "neutral";
}

/** Matches a node against one of the Bubble Map filter lenses. */
export function matchesGraphFilter(node: ForensicsNode, filter: GraphFilterId): boolean {
  if (filter === "all") return true;
  const ext = node as NodeExt;
  const hub = isHubNode(node);

  if (filter === "bundlers") {
    return (
      hasRole(node, "bundler") ||
      hasRole(node, "delayed") ||
      (node.slotDelta === 0 && !hasRole(node, "creator"))
    );
  }
  if (filter === "clusters") {
    return node.clusterId !== null || hasRole(node, "cluster") || hasRole(node, "distributor") || hub;
  }
  if (filter === "hop2") {
    return (
      hasRole(node, "hop2") ||
      (hub && (hasRole(node, "hop2") || hasRole(node, "distributor")))
    );
  }
  if (filter === "hidden") {
    return hasRole(node, "hidden");
  }
  // "bridge" lens matches the Bridge / Fresh KPI strip strictly (bridge/mixer + fresh wallets).
  return hasRole(node, "bridge") || hasRole(node, "fresh");
}

interface EdgeRenderSpec {
  stroke: string;
  width: number;
  dash?: string;
  directed: boolean;
  markerTone: "crimson" | "amber" | "bone";
}

function resolveEdgeSpec(edge: ForensicsEdge): EdgeRenderSpec {
  const kind: string = edge.kind;
  const ext = edge as EdgeExt;
  const explicitDir = typeof ext.directed === "boolean" ? ext.directed : null;

  if (kind === "transfer") {
    return {
      stroke: "#ef4444",
      width: 1.8,
      directed: explicitDir ?? true,
      markerTone: "crimson",
    };
  }
  if (kind === "hop2") {
    return {
      stroke: "#f97316",
      width: 1.6,
      dash: "5 2.5",
      directed: explicitDir ?? true,
      markerTone: "amber",
    };
  }
  if (kind === "funder") {
    return {
      stroke: "#f59e0b",
      width: 1.5,
      dash: "4 2.5",
      directed: explicitDir ?? true,
      markerTone: "amber",
    };
  }
  if (kind === "bundle") {
    return {
      stroke: "#dc2626",
      width: 1.5,
      dash: "2.5 2",
      directed: explicitDir ?? false,
      markerTone: "crimson",
    };
  }
  if (kind === "sync") {
    return {
      stroke: "#e5d8cf",
      width: 1.4,
      dash: "2 2.5",
      directed: explicitDir ?? false,
      markerTone: "bone",
    };
  }
  return {
    stroke: "#e5d8cf",
    width: 1.4,
    dash: "4 3",
    directed: explicitDir ?? true,
    markerTone: "bone",
  };
}

function formatEdgeProof(edge: ForensicsEdge): string | null {
  const ext = edge as EdgeExt;
  if (typeof ext.sol === "number" && Number.isFinite(ext.sol) && ext.sol > 0) {
    return formatCompactSol(ext.sol);
  }
  if (typeof ext.pct === "number" && Number.isFinite(ext.pct) && ext.pct > 0) {
    return formatShare(ext.pct);
  }
  if (edge.label) {
    const solMatch = edge.label.match(/(\d+(?:\.\d+)?)\s*SOL/i);
    if (solMatch) {
      const val = Number.parseFloat(solMatch[1]);
      if (Number.isFinite(val) && val > 0) return formatCompactSol(val);
    }
    const pctMatch = edge.label.match(/(\d+(?:\.\d+)?)\s*%/);
    if (pctMatch) {
      const val = Number.parseFloat(pctMatch[1]);
      if (Number.isFinite(val) && val > 0) return formatShare(val);
    }
  }
  const kind: string = edge.kind;
  if (kind === "bundle") return "B0";
  if (kind === "hop2") return "2-HOP";
  if (kind === "transfer") return "SPLIT";
  if (kind === "funder") return "FUND";
  if (kind === "sync") return "SYNC";
  if (kind === "bridge") return "BRG";
  return null;
}

function hexPoints(cx: number, cy: number, radius: number): string {
  const pts: string[] = [];
  for (let i = 0; i < 6; i++) {
    const angle = (Math.PI / 3) * i;
    pts.push(`${round1(cx + Math.cos(angle) * radius)},${round1(cy + Math.sin(angle) * radius)}`);
  }
  return pts.join(" ");
}

function describeNodeAria(item: PlacedGraphNode): string {
  const { node, isHub, shortTag } = item;
  const ext = node as NodeExt;
  if (isHub) {
    const label = ext.hubLabel ?? node.funderLabel ?? shortTag ?? "Cluster hub";
    return `${label} (${short(node.address, 4)}), hub origin${safePct(node.pct) > 0 ? `, ${formatShare(node.pct)} of supply` : ""}`;
  }
  const tagText = shortTag ? `, ${shortTag}` : "";
  return `${short(node.address, 4)}, ${formatShare(node.pct)} of supply${tagText}`;
}

/**
 * Deterministic molecular & constellation physics layout with 48 relaxation passes
 * and exact aspect-preserving auto-fit framing (`fitBox`).
 */
export function computeGraphLayout(
  report: ForensicsReport,
  options: { compact: boolean; width: number; height: number; hideUnlinked?: boolean },
): GraphLayout {
  const compact = options.compact;
  const width = Math.max(64, Math.round(options.width));
  const height = Math.max(64, Math.round(options.height));
  const hideUnlinked = Boolean(options.hideUnlinked);
  const cx = width / 2;
  const cy = height / 2;
  const aspect = width / height;

  // Deduplicate nodes deterministically, preferring larger share (or non-hub on tie).
  const deduped = new Map<string, ForensicsNode>();
  for (const raw of report.nodes) {
    const prev = deduped.get(raw.address);
    if (!prev) {
      deduped.set(raw.address, raw);
    } else {
      const prevPct = safePct(prev.pct);
      const rawPct = safePct(raw.pct);
      if (rawPct > prevPct || (rawPct === prevPct && isHubNode(prev) && !isHubNode(raw))) {
        deduped.set(raw.address, raw);
      }
    }
  }

  let workingNodes = [...deduped.values()].sort(
    (a, b) =>
      (isHubNode(b) ? 1 : 0) - (isHubNode(a) ? 1 : 0) ||
      safePct(b.pct) - safePct(a.pct) ||
      a.address.localeCompare(b.address),
  );

  // Build quick edge endpoint set to preserve linked hubs/holders during filtering.
  const rawEdges = report.edges.filter(
    (e) => e.from !== e.to && deduped.has(e.from) && deduped.has(e.to),
  );
  const edgeEndpoints = new Set<string>();
  const edgeDegree = new Map<string, number>();
  for (const e of rawEdges) {
    edgeEndpoints.add(e.from);
    edgeEndpoints.add(e.to);
    edgeDegree.set(e.from, (edgeDegree.get(e.from) ?? 0) + 1);
    edgeDegree.set(e.to, (edgeDegree.get(e.to) ?? 0) + 1);
  }

  // Sort clusters deterministically by total supply share descending.
  const sortedClusters = [...report.clusters].sort(
    (a, b) => safePct(b.totalPct) - safePct(a.totalPct) || b.count - a.count || a.id - b.id,
  );

  const clusterWalletsMap = new Map<number, Set<string>>();
  for (const c of sortedClusters) {
    const set = new Set<string>(c.wallets);
    if (c.root && deduped.has(c.root)) set.add(c.root);
    clusterWalletsMap.set(c.id, set);
  }

  const isLinkedAddress = (node: ForensicsNode): boolean => {
    if (isHubNode(node)) return true;
    if (node.clusterId !== null) return true;
    if (edgeEndpoints.has(node.address)) return true;
    for (const set of clusterWalletsMap.values()) {
      if (set.has(node.address)) return true;
    }
    return false;
  };

  if (hideUnlinked) {
    workingNodes = workingNodes.filter((n) => isLinkedAddress(n));
  } else if (compact && workingNodes.length > 48) {
    const priority = workingNodes.filter((n) => isLinkedAddress(n) || n.roles.length > 0);
    const prioritySet = new Set(priority.map((n) => n.address));
    const rest = workingNodes.filter((n) => !prioritySet.has(n.address));
    const cap = Math.max(48, priority.length);
    workingNodes = [...priority, ...rest.slice(0, Math.max(0, cap - priority.length))];
  }

  if (!workingNodes.length) {
    return {
      nodes: [],
      byAddress: new Map(),
      hulls: [],
      edges: [],
      connected: new Map(),
      fitBox: { x: 0, y: 0, w: width, h: height },
    };
  }

  const nodeLookup = new Map(workingNodes.map((n) => [n.address, n]));

  // Assign every clustered wallet & hub node deterministically to its primary cluster.
  const clusterMembership = new Map<number, ForensicsNode[]>();
  const clusterById = new Map<number, ForensicsCluster>();
  const assignedCluster = new Map<string, number>();

  for (const c of sortedClusters) {
    clusterById.set(c.id, c);
    clusterMembership.set(c.id, []);
  }

  // 1) Root nodes first so hubs anchor their cluster pocket.
  for (const c of sortedClusters) {
    if (c.root && !assignedCluster.has(c.root)) {
      const rootNode = nodeLookup.get(c.root);
      if (rootNode) {
        assignedCluster.set(c.root, c.id);
        clusterMembership.get(c.id)!.push(rootNode);
      }
    }
  }
  // 2) Explicit cluster.wallets list.
  for (const c of sortedClusters) {
    const members = clusterMembership.get(c.id)!;
    for (const wallet of c.wallets) {
      if (assignedCluster.has(wallet)) continue;
      const found = nodeLookup.get(wallet);
      if (found) {
        assignedCluster.set(wallet, c.id);
        members.push(found);
      }
    }
  }
  // 3) Node-level clusterId fallback.
  for (const n of workingNodes) {
    if (assignedCluster.has(n.address)) continue;
    if (n.clusterId !== null && clusterMembership.has(n.clusterId)) {
      assignedCluster.set(n.address, n.clusterId);
      clusterMembership.get(n.clusterId)!.push(n);
    }
  }
  // 4) Unassigned hub nodes attach to the primary cluster they connect to via edges.
  for (const n of workingNodes) {
    if (!isHubNode(n) || assignedCluster.has(n.address)) continue;
    for (const e of rawEdges) {
      const peer = e.from === n.address ? e.to : e.to === n.address ? e.from : null;
      if (!peer) continue;
      const peerCluster = assignedCluster.get(peer);
      if (peerCluster !== undefined) {
        assignedCluster.set(n.address, peerCluster);
        clusterMembership.get(peerCluster)!.push(n);
        break;
      }
    }
  }

  const activeClusters = sortedClusters.filter(
    (c) => (clusterMembership.get(c.id)?.length ?? 0) > 0,
  );
  const unlinked = workingNodes
    .filter((n) => !assignedCluster.has(n.address))
    .sort((a, b) => safePct(b.pct) - safePct(a.pct) || a.address.localeCompare(b.address));

  // Proportional radii with gentle density scaling so 8-node and 50-node coins both feel balanced.
  const tight = compact && height < 140;
  const minR = tight ? 4.8 : compact ? 5.6 : 8.5;
  const maxR = compact ? clamp(Math.floor(height * 0.2), 18, 25) : 44;
  const gain = tight ? 3.2 : compact ? 3.8 : 6.6;

  const rawRadius = (node: ForensicsNode): number => {
    if (isHubNode(node)) {
      const deg = edgeDegree.get(node.address) ?? 0;
      const bonus = deg >= 4 ? (compact ? 1.8 : 2.8) : 0;
      return (tight ? 10 : compact ? 11.5 : 17.5) + bonus;
    }
    return clamp(minR + Math.sqrt(safePct(node.pct)) * gain, minR, maxR);
  };

  const rawArea = workingNodes.reduce((sum, n) => {
    const r = rawRadius(n);
    return sum + Math.PI * r * r;
  }, 0);
  const targetArea = width * height * (compact ? 0.34 : 0.36);
  const densityScale =
    rawArea > targetArea ? clamp(Math.sqrt(targetArea / rawArea), 0.72, 1) : 1;

  const nodeRadius = (node: ForensicsNode): number => {
    const base = rawRadius(node) * densityScale;
    if (isHubNode(node)) return Math.max(compact ? 9 : 14, base);
    return Math.max(compact ? 4.2 : 6.8, base);
  };

  // Spacing constants tuned for tight molecular clusters & cohesive galaxy silhouette.
  const memberGap = tight ? 3.8 : compact ? 4.8 : 9;
  const crossClusterGap = tight ? 10 : compact ? 13 : 24;
  const unlinkedGap = tight ? 7 : compact ? 9 : 16;
  const unlinkedPeerGap = tight ? 3.2 : compact ? 4.2 : 8;

  // Build adjacency for intra-cluster 2-hop radial hierarchy.
  const validEdges = rawEdges.filter((e) => nodeLookup.has(e.from) && nodeLookup.has(e.to));
  const directedPairSet = new Set<string>();
  const childrenByParent = new Map<string, string[]>();
  for (const e of validEdges) {
    const spec = resolveEdgeSpec(e);
    if (spec.directed) {
      directedPairSet.add(`${e.from}>${e.to}`);
      const list = childrenByParent.get(e.from) ?? [];
      list.push(e.to);
      childrenByParent.set(e.from, list);
    }
  }

  // Phase A: Macro-layout of cluster pockets tightly near center, shaped to the widescreen viewport.
  interface Pocket {
    cluster: ForensicsCluster;
    x: number;
    y: number;
    pocketR: number;
    members: ForensicsNode[];
  }

  const clampedAspect = clamp(aspect, 1.0, compact ? 2.8 : 2.2);
  const aspectX = Math.pow(clampedAspect, compact ? 0.9 : 0.72);
  const aspectY = 1 / Math.pow(clampedAspect, compact ? 0.7 : 0.55);

  const pockets: Pocket[] = activeClusters.map((cluster, idx) => {
    const members = [...(clusterMembership.get(cluster.id) ?? [])].sort((a, b) => {
      const aRoot = a.address === cluster.root ? 1 : 0;
      const bRoot = b.address === cluster.root ? 1 : 0;
      if (aRoot !== bRoot) return bRoot - aRoot;
      const aHub = isHubNode(a) ? 1 : 0;
      const bHub = isHubNode(b) ? 1 : 0;
      if (aHub !== bHub) return bHub - aHub;
      const aCreator = hasRole(a, "creator") ? 1 : 0;
      const bCreator = hasRole(b, "creator") ? 1 : 0;
      if (aCreator !== bCreator) return bCreator - aCreator;
      const aDeg = edgeDegree.get(a.address) ?? 0;
      const bDeg = edgeDegree.get(b.address) ?? 0;
      if (aDeg !== bDeg) return bDeg - aDeg;
      return safePct(b.pct) - safePct(a.pct) || a.address.localeCompare(b.address);
    });

    const area = members.reduce((sum, n) => {
      const r = nodeRadius(n) + memberGap * 0.6;
      return sum + Math.PI * r * r;
    }, 0);
    const pocketR = Math.sqrt(area / Math.PI) * 1.15 + (compact ? 5 : 10);

    let px = cx;
    let py = cy;
    const total = activeClusters.length;

    if (total === 1) {
      px = cx;
      py = cy;
    } else if (total === 2) {
      const sign = idx === 0 ? -1 : 1;
      px = cx + sign * (pocketR + crossClusterGap * 0.6) * 0.98 * aspectX;
      py = cy + sign * (compact ? 4 : 8);
    } else if (total === 3) {
      const spread = pocketR * 1.2 + crossClusterGap * 0.72;
      const coords: [number, number][] = [
        [cx - spread * 1.05 * aspectX, cy - spread * 0.16 * aspectY],
        [cx + spread * 1.05 * aspectX, cy - spread * 0.12 * aspectY],
        [cx, cy + spread * 0.62 * aspectY],
      ];
      [px, py] = coords[idx];
    } else {
      const angle = idx === 0 ? 0 : -Math.PI * 0.68 + idx * GOLDEN_ANGLE;
      const radial = idx === 0 ? 0 : Math.sqrt(idx) * (pocketR * 0.95 + crossClusterGap * 0.65);
      px = cx + Math.cos(angle) * radial * aspectX;
      py = cy + Math.sin(angle) * radial * aspectY;
    }

    return { cluster, x: px, y: py, pocketR, members };
  });

  // Pack pockets snugly along the widescreen aspect without overlap.
  for (let step = 0; step < 18; step++) {
    for (const p of pockets) {
      p.x += (cx - p.x) * (0.04 / aspectX);
      p.y += (cy - p.y) * (0.075 * aspectX);
    }
    for (let i = 0; i < pockets.length; i++) {
      for (let j = i + 1; j < pockets.length; j++) {
        const a = pockets[i];
        const b = pockets[j];
        let dx = b.x - a.x;
        let dy = b.y - a.y;
        let dist = Math.hypot(dx, dy);
        if (dist < 0.001) {
          const theta = (i + 1) * GOLDEN_ANGLE;
          dx = Math.cos(theta);
          dy = Math.sin(theta);
          dist = 1;
        }
        const needed = a.pocketR + b.pocketR + crossClusterGap * 0.75;
        if (dist < needed) {
          const push = (needed - dist) * 0.52;
          const ux = dx / dist;
          const uy = dy / dist;
          a.x -= ux * push;
          a.y -= uy * push;
          b.x += ux * push;
          b.y += uy * push;
        }
      }
    }
  }

  interface Body {
    node: ForensicsNode;
    x: number;
    y: number;
    r: number;
    clusterId: number | null;
    isAnchorHub: boolean;
    tone: ToneId;
    isCreator: boolean;
    isHub: boolean;
    shortTag: string | null;
  }

  const bodies: Body[] = [];
  const bodyByAddr = new Map<string, Body>();

  // Phase B: Molecular hub-and-spoke placement inside each cluster pocket.
  for (const pocket of pockets) {
    const baseAngle = (hashString(String(pocket.cluster.id)) % 360) * (Math.PI / 180);
    const centerNode = pocket.members[0];
    const centerR = centerNode ? nodeRadius(centerNode) : minR;
    const centerIsHub =
      centerNode !== undefined &&
      (isHubNode(centerNode) ||
        centerNode.address === pocket.cluster.root ||
        hasRole(centerNode, "creator") ||
        hasRole(centerNode, "distributor"));

    const clusterMemberSet = new Set(pocket.members.map((m) => m.address));
    const directChildren = centerNode
      ? new Set(
          (childrenByParent.get(centerNode.address) ?? []).filter((addr) =>
            clusterMemberSet.has(addr),
          ),
        )
      : new Set<string>();

    const placedInPocket = new Map<string, { x: number; y: number; angle: number }>();

    pocket.members.forEach((member, idx) => {
      const r = nodeRadius(member);
      const hub = isHubNode(member);
      let x = pocket.x;
      let y = pocket.y;
      let angle = baseAngle;

      if (idx === 0) {
        x = pocket.x;
        y = pocket.y;
      } else {
        // Check if this member is a 2-hop grandchild of an already-placed direct child.
        let parentPos: { x: number; y: number; angle: number } | null = null;
        if (centerIsHub && !directChildren.has(member.address)) {
          for (const candidate of directChildren) {
            const kids = childrenByParent.get(candidate);
            if (kids && kids.includes(member.address)) {
              const pos = placedInPocket.get(candidate);
              if (pos) {
                parentPos = pos;
                break;
              }
            }
          }
        }

        if (parentPos) {
          const fan = ((idx % 3) - 1) * 0.42;
          angle = parentPos.angle + fan;
          const hopDist = r * 2 + memberGap * 1.9;
          x = parentPos.x + Math.cos(angle) * hopDist;
          y = parentPos.y + Math.sin(angle) * hopDist;
        } else if (centerIsHub && pocket.members.length <= 8) {
          const ringCount = pocket.members.length - 1;
          angle = baseAngle + ((idx - 1) / Math.max(ringCount, 1)) * Math.PI * 2;
          const orbit = centerR + r + memberGap * 1.45;
          x = pocket.x + Math.cos(angle) * orbit;
          y = pocket.y + Math.sin(angle) * orbit * 0.94;
        } else {
          angle = baseAngle + idx * GOLDEN_ANGLE;
          const orbit =
            centerR + r + memberGap * 1.2 + Math.sqrt(idx - 1) * (compact ? 7.2 : 13.5);
          x = pocket.x + Math.cos(angle) * orbit;
          y = pocket.y + Math.sin(angle) * orbit * 0.92;
        }
      }

      placedInPocket.set(member.address, { x, y, angle });

      const body: Body = {
        node: member,
        x,
        y,
        r,
        clusterId: pocket.cluster.id,
        isAnchorHub: idx === 0 && centerIsHub,
        tone: resolveNodeTone(member, hub, pocket.cluster.kind),
        isCreator: hasRole(member, "creator"),
        isHub: hub,
        shortTag: resolveShortTag(member, hub),
      };
      bodies.push(body);
      bodyByAddr.set(member.address, body);
    });
  }

  // Phase C: Cohesive orbital ring for unlinked holders right around cluster pockets
  // (or a tight central phyllotaxis galaxy when no clusters exist).
  const hasClusters = pockets.length > 0;
  let coreHalfW = compact ? 24 : 46;
  let coreHalfH = compact ? 18 : 36;
  if (hasClusters && bodies.length > 0) {
    let cMinX = Infinity;
    let cMaxX = -Infinity;
    let cMinY = Infinity;
    let cMaxY = -Infinity;
    for (const b of bodies) {
      cMinX = Math.min(cMinX, b.x - b.r);
      cMaxX = Math.max(cMaxX, b.x + b.r);
      cMinY = Math.min(cMinY, b.y - b.r);
      cMaxY = Math.max(cMaxY, b.y + b.r);
    }
    coreHalfW = Math.max(coreHalfW, (cMaxX - cMinX) / 2);
    coreHalfH = Math.max(coreHalfH, (cMaxY - cMinY) / 2);
  }

  unlinked.forEach((member, idx) => {
    const r = nodeRadius(member);
    const hub = isHubNode(member);
    const theta = idx * GOLDEN_ANGLE + 0.42;
    let x: number;
    let y: number;

    if (hasClusters) {
      const ringStep = Math.sqrt(idx + 0.6) * (compact ? 6.8 : 13.5);
      const rx = coreHalfW + unlinkedGap + r + ringStep * aspectX;
      const ry = coreHalfH + unlinkedGap * 0.85 + r + ringStep * aspectY;
      x = cx + Math.cos(theta) * rx;
      y = cy + Math.sin(theta) * ry;
    } else if (idx === 0) {
      x = cx;
      y = cy;
    } else {
      const step = Math.sqrt(idx) * (compact ? 11.5 : 21.5);
      x = cx + Math.cos(theta) * step * aspectX;
      y = cy + Math.sin(theta) * step * aspectY;
    }

    const body: Body = {
      node: member,
      x,
      y,
      r,
      clusterId: null,
      isAnchorHub: false,
      tone: resolveNodeTone(member, hub, null),
      isCreator: hasRole(member, "creator"),
      isHub: hub,
      shortTag: resolveShortTag(member, hub),
    };
    bodies.push(body);
    bodyByAddr.set(member.address, body);
  });

  // Pre-index edges for fast spring relaxation.
  const bodyIndex = new Map<string, number>();
  bodies.forEach((b, i) => bodyIndex.set(b.node.address, i));

  const edgeSprings: { a: number; b: number; ideal: number; directed: boolean }[] = [];
  for (const e of validEdges) {
    const ia = bodyIndex.get(e.from);
    const ib = bodyIndex.get(e.to);
    if (ia === undefined || ib === undefined || ia === ib) continue;
    const ba = bodies[ia];
    const bb = bodies[ib];
    const spec = resolveEdgeSpec(e);
    const kind: string = e.kind;
    const extra =
      kind === "hop2" || kind === "funder" || kind === "bridge"
        ? compact
          ? 9
          : 17
        : compact
          ? 6.5
          : 12.5;
    edgeSprings.push({
      a: ia,
      b: ib,
      ideal: ba.r + bb.r + extra,
      directed: spec.directed,
    });
  }

  // Group body indices by cluster for dynamic cluster centroid cohesion.
  const clusterIndices = new Map<number, number[]>();
  bodies.forEach((b, idx) => {
    if (b.clusterId === null) return;
    const arr = clusterIndices.get(b.clusterId) ?? [];
    arr.push(idx);
    clusterIndices.set(b.clusterId, arr);
  });

  // Phase D: 48 deterministic relaxation passes (elliptical center gravity + cluster cohesion + edge springs + collision separation).
  const crowdDamp = 1 / Math.sqrt(Math.max(1, bodies.length / 22));
  const gravityX = (compact ? 0.036 : 0.06) * crowdDamp / Math.pow(clampedAspect, compact ? 1.15 : 0.85);
  const gravityY = (compact ? 0.088 : 0.06) * crowdDamp * Math.pow(clampedAspect, compact ? 1.05 : 0.95);

  for (let iter = 0; iter < RELAXATION_PASSES; iter++) {
    const settling = iter >= RELAXATION_PASSES - 14;

    if (!settling) {
      // Compute live cluster anchor centers (preferring hub/root position when present).
      const clusterCenters = new Map<number, { x: number; y: number }>();
      for (const [cid, indices] of clusterIndices) {
        const anchorIdx = indices.find((idx) => bodies[idx].isAnchorHub);
        if (anchorIdx !== undefined) {
          clusterCenters.set(cid, { x: bodies[anchorIdx].x, y: bodies[anchorIdx].y });
        } else {
          let sx = 0;
          let sy = 0;
          for (const idx of indices) {
            sx += bodies[idx].x;
            sy += bodies[idx].y;
          }
          clusterCenters.set(cid, { x: sx / indices.length, y: sy / indices.length });
        }
      }

      // Gentle center gravity + intra-cluster cohesion.
      for (const b of bodies) {
        if (b.clusterId !== null) {
          const anchor = clusterCenters.get(b.clusterId);
          if (anchor && !b.isAnchorHub) {
            b.x += (anchor.x - b.x) * 0.075;
            b.y += (anchor.y - b.y) * 0.075;
          }
          // Keep cluster constellation compactly anchored around viewport center.
          b.x += (cx - b.x) * (gravityX * 0.5);
          b.y += (cy - b.y) * (gravityY * 0.65);
        } else {
          // Pull unlinked orbital holders snugly toward the galaxy core along viewport aspect.
          b.x += (cx - b.x) * gravityX;
          b.y += (cy - b.y) * gravityY;
        }
      }

      // Edge spring attraction keeps linked nodes clearly paired with room for arrows.
      for (const s of edgeSprings) {
        const a = bodies[s.a];
        const b = bodies[s.b];
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const dist = Math.hypot(dx, dy);
        if (dist > s.ideal && dist > 0.001) {
          const pull = (dist - s.ideal) * 0.055;
          const ux = dx / dist;
          const uy = dy / dist;
          const wA = a.isAnchorHub ? 0.25 : b.r / (a.r + b.r);
          const wB = b.isAnchorHub ? 0.25 : a.r / (a.r + b.r);
          a.x += ux * pull * wA;
          a.y += uy * pull * wA;
          b.x -= ux * pull * wB;
          b.y -= uy * pull * wB;
        }
      }
    }

    // Pairwise overlap separation (heavier whales & hub nodes resist displacement).
    const sepStrength = settling ? 0.84 : 0.6;
    for (let i = 0; i < bodies.length; i++) {
      for (let j = i + 1; j < bodies.length; j++) {
        const a = bodies[i];
        const b = bodies[j];

        const sameCluster = a.clusterId !== null && a.clusterId === b.clusterId;
        const hasDir =
          directedPairSet.has(`${a.node.address}>${b.node.address}`) ||
          directedPairSet.has(`${b.node.address}>${a.node.address}`);

        let gap: number;
        if (sameCluster) {
          gap = memberGap + (hasDir ? (compact ? 3 : 5.5) : 0);
        } else if (a.clusterId !== null && b.clusterId !== null) {
          gap = crossClusterGap;
        } else if (a.clusterId !== null || b.clusterId !== null) {
          gap = unlinkedGap;
        } else {
          gap = unlinkedPeerGap;
        }

        const hubPadA = a.isHub ? a.r * 0.14 : a.isCreator ? (compact ? 2 : 3.2) : 0;
        const hubPadB = b.isHub ? b.r * 0.14 : b.isCreator ? (compact ? 2 : 3.2) : 0;
        const needed = a.r + b.r + hubPadA + hubPadB + gap;

        let dx = b.x - a.x;
        let dy = b.y - a.y;
        let dist = Math.hypot(dx, dy);

        if (dist < 0.001) {
          const fallback = (i * 37 + j * 19) * GOLDEN_ANGLE;
          dx = Math.cos(fallback);
          dy = Math.sin(fallback);
          dist = 1;
        }

        if (dist < needed) {
          const overlap = needed - dist;
          const ux = dx / dist;
          const uy = dy / dist;
          const massA = a.r * (a.isAnchorHub ? 1.45 : 1);
          const massB = b.r * (b.isAnchorHub ? 1.45 : 1);
          const totalMass = massA + massB;
          const weightA = massB / totalMass;
          const weightB = massA / totalMass;
          a.x -= ux * overlap * weightA * sepStrength;
          a.y -= uy * overlap * weightA * sepStrength;
          b.x += ux * overlap * weightB * sepStrength;
          b.y += uy * overlap * weightB * sepStrength;
        }
      }
    }
  }

  // Re-center the relaxed constellation neatly around (cx, cy) so coordinates stay clean.
  let rawMinX = Infinity;
  let rawMaxX = -Infinity;
  let rawMinY = Infinity;
  let rawMaxY = -Infinity;
  for (const b of bodies) {
    rawMinX = Math.min(rawMinX, b.x - b.r);
    rawMaxX = Math.max(rawMaxX, b.x + b.r);
    rawMinY = Math.min(rawMinY, b.y - b.r);
    rawMaxY = Math.max(rawMaxY, b.y + b.r);
  }
  const shiftX = cx - (rawMinX + rawMaxX) / 2;
  const shiftY = cy - (rawMinY + rawMaxY) / 2;

  const placed: PlacedGraphNode[] = bodies.map((b) => ({
    node: b.node,
    x: round1(b.x + shiftX),
    y: round1(b.y + shiftY),
    r: round1(b.r),
    tone: b.tone,
    isCreator: b.isCreator,
    isHub: b.isHub,
    shortTag: b.shortTag,
  }));

  const byAddress = new Map(placed.map((p) => [p.node.address, p]));

  // Build connected component sets using edges + cluster membership.
  const adjacency = new Map<string, Set<string>>();
  for (const p of placed) {
    adjacency.set(p.node.address, new Set([p.node.address]));
  }
  for (const e of validEdges) {
    adjacency.get(e.from)?.add(e.to);
    adjacency.get(e.to)?.add(e.from);
  }
  for (const c of activeClusters) {
    const members = (clusterMembership.get(c.id) ?? []).filter((m) => byAddress.has(m.address));
    for (let i = 0; i < members.length; i++) {
      for (let j = i + 1; j < members.length; j++) {
        adjacency.get(members[i].address)?.add(members[j].address);
        adjacency.get(members[j].address)?.add(members[i].address);
      }
    }
  }

  const connected = new Map<string, Set<string>>();
  for (const p of placed) {
    if (connected.has(p.node.address)) continue;
    const comp = new Set<string>([p.node.address]);
    const queue = [p.node.address];
    while (queue.length > 0) {
      const curr = queue.shift()!;
      for (const next of adjacency.get(curr) ?? []) {
        if (!comp.has(next)) {
          comp.add(next);
          queue.push(next);
        }
      }
    }
    for (const member of comp) connected.set(member, comp);
  }

  // Phase E: Tight minimum-enclosing cluster hulls from final relaxed coordinates.
  const hulls: ClusterHull[] = [];
  for (const cluster of activeClusters) {
    const members = (clusterMembership.get(cluster.id) ?? [])
      .map((m) => byAddress.get(m.address))
      .filter((m): m is PlacedGraphNode => Boolean(m));
    if (members.length < 2) continue;

    let hMinX = Infinity;
    let hMaxX = -Infinity;
    let hMinY = Infinity;
    let hMaxY = -Infinity;
    for (const m of members) {
      hMinX = Math.min(hMinX, m.x - m.r);
      hMaxX = Math.max(hMaxX, m.x + m.r);
      hMinY = Math.min(hMinY, m.y - m.r);
      hMaxY = Math.max(hMaxY, m.y + m.r);
    }

    let hcx = (hMinX + hMaxX) / 2;
    let hcy = (hMinY + hMaxY) / 2;

    // 8-pass enclosing circle refinement shrinks loose corner slack on triangular/linear clusters.
    for (let s = 0; s < 8; s++) {
      let farthest: PlacedGraphNode = members[0];
      let maxD = -1;
      for (const m of members) {
        const d = Math.hypot(m.x - hcx, m.y - hcy) + m.r;
        if (d > maxD) {
          maxD = d;
          farthest = m;
        }
      }
      const dx = farthest.x - hcx;
      const dy = farthest.y - hcy;
      const d = Math.hypot(dx, dy);
      if (d > 0.5) {
        hcx += (dx / d) * (maxD * 0.08);
        hcy += (dy / d) * (maxD * 0.08);
      }
    }

    let maxRadius = 0;
    for (const m of members) {
      const rim = m.isHub ? m.r * 1.15 : m.r + (m.isCreator ? (compact ? 2.5 : 4) : 0);
      const d = Math.hypot(m.x - hcx, m.y - hcy) + rim;
      if (d > maxRadius) maxRadius = d;
    }

    hulls.push({
      cluster,
      cx: round1(hcx),
      cy: round1(hcy),
      r: round1(maxRadius + (compact ? 5.5 : 11)),
      tone: resolveClusterTone(cluster.kind),
      index: hulls.length,
    });
  }

  // Phase F: Exact Auto-Fit bounding box preserving viewport aspect ratio.
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;

  for (const p of placed) {
    const extra = p.isHub ? p.r * 0.22 + 2 : p.isCreator ? (compact ? 3 : 4.5) : 1.5;
    minX = Math.min(minX, p.x - p.r - extra);
    maxX = Math.max(maxX, p.x + p.r + extra);
    minY = Math.min(minY, p.y - p.r - extra);
    maxY = Math.max(maxY, p.y + p.r + extra);
  }
  for (const h of hulls) {
    minX = Math.min(minX, h.cx - h.r);
    maxX = Math.max(maxX, h.cx + h.r);
    // Reserve clean headroom above/below each hull for its collision-avoided monospace cluster share badge.
    minY = Math.min(minY, h.cy - h.r - (compact ? 14 : 20));
    maxY = Math.max(maxY, h.cy + h.r + (compact ? 6 : 12));
  }

  const fitPad = compact ? 10 : 22;
  const minFitW =
    placed.length <= 2
      ? width * 0.44
      : placed.length <= 4
        ? width * 0.36
        : width * 0.28;
  const minFitH = minFitW / aspect;

  const contentW = Math.max(maxX - minX + fitPad * 2, minFitW);
  const contentH = Math.max(maxY - minY + fitPad * 2, minFitH);
  const midX = (minX + maxX) / 2;
  const midY = (minY + maxY) / 2;

  let fitW: number;
  let fitH: number;
  if (contentW / contentH > aspect) {
    fitW = contentW;
    fitH = contentW / aspect;
  } else {
    fitH = contentH;
    fitW = contentH * aspect;
  }

  const fitBox = {
    x: round1(midX - fitW / 2),
    y: round1(midY - fitH / 2),
    w: round1(fitW),
    h: round1(fitH),
  };

  return {
    nodes: placed,
    byAddress,
    hulls,
    edges: validEdges,
    connected,
    fitBox,
  };
}

/**
 * Interactive Bubblemaps-grade forensic canvas renderer in Blood's obsidian/crimson/amber/bone language.
 */
export function ClusterMapGraph({
  layout,
  compact,
  width,
  height,
  highlightedSet,
  activeAddress,
  selectedAddress,
  activeClusterId,
  focusClusterId = null,
  zoom,
  pan,
  onPanChange,
  onZoomChange,
  onHoverNode,
  onSelectNode,
  onSelectCluster,
  onCompactClick,
}: ClusterMapGraphProps): JSX.Element {
  const uid = useId().replace(/:/g, "");
  const svgRef = useRef<SVGSVGElement | null>(null);
  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    panX: number;
    panY: number;
    moved: boolean;
  } | null>(null);
  const suppressClickRef = useRef(false);

  const safeWidth = Math.max(64, width);
  const safeHeight = Math.max(64, height);
  const aspect = safeWidth / safeHeight;
  const safeZoom = compact ? 1 : clamp(Number.isFinite(zoom) ? zoom : 1, MIN_ZOOM, MAX_ZOOM);

  // Compute camera base box: either auto-fitted whole galaxy or focused cluster hull.
  const baseBox = useMemo(() => {
    const fb = layout.fitBox;
    if (compact || focusClusterId === null || focusClusterId === undefined) return fb;
    const targetHull = layout.hulls.find((h) => h.cluster.id === focusClusterId);
    if (!targetHull) return fb;

    const minBoxW = fb.w * 0.36;
    const targetDiam = Math.max(targetHull.r * 2.75, fb.h * 0.42);
    let bw = Math.min(fb.w, Math.max(minBoxW, targetDiam * aspect));
    let bh = bw / aspect;
    if (bh < targetDiam) {
      bh = Math.min(fb.h, targetDiam);
      bw = bh * aspect;
    }
    return {
      x: round1(targetHull.cx - bw / 2),
      y: round1(targetHull.cy - bh / 2),
      w: round1(bw),
      h: round1(bh),
    };
  }, [layout.fitBox, layout.hulls, compact, focusClusterId, aspect]);

  const viewW = baseBox.w / safeZoom;
  const viewH = baseBox.h / safeZoom;
  const panX = compact ? 0 : Number.isFinite(pan.x) ? pan.x : 0;
  const panY = compact ? 0 : Number.isFinite(pan.y) ? pan.y : 0;
  const viewX = baseBox.x + (baseBox.w - viewW) / 2 - panX;
  const viewY = baseBox.y + (baseBox.h - viewH) / 2 - panY;

  // World units per CSS pixel at current camera framing (keeps strokes & typography crisp at all scales).
  const baseUnit = baseBox.w / safeWidth;
  const viewUnit = viewW / safeWidth;
  const strokeUnit = clamp(baseUnit, 0.55, 1.35);

  // Keep latest view metrics accessible to the native non-passive wheel zoom listener.
  const cameraRef = useRef({
    baseBox,
    viewX,
    viewY,
    viewW,
    viewH,
    safeZoom,
    panX,
    panY,
    onZoomChange,
    onPanChange,
  });
  cameraRef.current = {
    baseBox,
    viewX,
    viewY,
    viewW,
    viewH,
    safeZoom,
    panX,
    panY,
    onZoomChange,
    onPanChange,
  };

  useEffect(() => {
    const svg = svgRef.current;
    if (!svg || compact) return;

    const handleWheel = (event: WheelEvent) => {
      const cam = cameraRef.current;
      if (!cam.onZoomChange) return;
      event.preventDefault();

      const rect = svg.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;

      const nx = clamp((event.clientX - rect.left) / rect.width, 0, 1);
      const ny = clamp((event.clientY - rect.top) / rect.height, 0, 1);

      const factor = event.deltaY < 0 ? 1.14 : 1 / 1.14;
      const nextZoom = clamp(round2(cam.safeZoom * factor), MIN_ZOOM, MAX_ZOOM);
      if (Math.abs(nextZoom - cam.safeZoom) < 0.005) return;

      cam.onZoomChange(nextZoom);

      if (cam.onPanChange) {
        const wx = cam.viewX + nx * cam.viewW;
        const wy = cam.viewY + ny * cam.viewH;
        const nextW = cam.baseBox.w / nextZoom;
        const nextH = cam.baseBox.h / nextZoom;
        const nextViewX = wx - nx * nextW;
        const nextViewY = wy - ny * nextH;
        const maxPanX = cam.baseBox.w * 0.65;
        const maxPanY = cam.baseBox.h * 0.65;
        const nextPanX = clamp(
          cam.baseBox.x + (cam.baseBox.w - nextW) / 2 - nextViewX,
          -maxPanX,
          maxPanX,
        );
        const nextPanY = clamp(
          cam.baseBox.y + (cam.baseBox.h - nextH) / 2 - nextViewY,
          -maxPanY,
          maxPanY,
        );
        cam.onPanChange({ x: round1(nextPanX), y: round1(nextPanY) });
      }
    };

    svg.addEventListener("wheel", handleWheel, { passive: false });
    return () => svg.removeEventListener("wheel", handleWheel);
  }, [compact]);

  // Precompute parallel edge totals so multi-relationship links curve cleanly apart.
  const pairTotals = useMemo(() => {
    const counts = new Map<string, number>();
    for (const e of layout.edges) {
      const key = e.from < e.to ? `${e.from}:${e.to}` : `${e.to}:${e.from}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return counts;
  }, [layout.edges]);

  // Sort nodes for deterministic z-order: dimmed/unlinked -> linked -> hubs -> active/selected on top.
  const orderedNodes = useMemo(() => {
    return [...layout.nodes].sort((a, b) => {
      const aTop = a.node.address === activeAddress || a.node.address === selectedAddress ? 3 : 0;
      const bTop = b.node.address === activeAddress || b.node.address === selectedAddress ? 3 : 0;
      if (aTop !== bTop) return aTop - bTop;

      const aHub = a.isHub ? 2 : 0;
      const bHub = b.isHub ? 2 : 0;
      if (aHub !== bHub) return aHub - bHub;

      const aLinked = a.tone !== "neutral" ? 1 : 0;
      const bLinked = b.tone !== "neutral" ? 1 : 0;
      if (aLinked !== bLinked) return aLinked - bLinked;

      return b.r - a.r;
    });
  }, [layout.nodes, activeAddress, selectedAddress]);

  // Precompute curved edge paths & active edge proof annotations.
  const edgeGeometries = useMemo(() => {
    const pairCursor = new Map<string, number>();
    const hasInteraction =
      !compact &&
      (activeAddress !== null ||
        selectedAddress !== null ||
        activeClusterId !== null ||
        focusClusterId !== null);

    let activeProofCount = 0;

    return layout.edges
      .map((edge, idx) => {
        const from = layout.byAddress.get(edge.from);
        const to = layout.byAddress.get(edge.to);
        if (!from || !to) return null;

        const dx = to.x - from.x;
        const dy = to.y - from.y;
        const dist = Math.hypot(dx, dy);
        if (dist < 1) return null;

        const pairKey = edge.from < edge.to ? `${edge.from}:${edge.to}` : `${edge.to}:${edge.from}`;
        const totalInPair = pairTotals.get(pairKey) ?? 1;
        const indexInPair = pairCursor.get(pairKey) ?? 0;
        pairCursor.set(pairKey, indexInPair + 1);

        const spec = resolveEdgeSpec(edge);
        const ux = dx / dist;
        const uy = dy / dist;
        // Normal vector perpendicular to chord.
        const nx = -uy;
        const ny = ux;

        let curveSign: number;
        let curveMag: number;
        if (totalInPair > 1) {
          curveSign = indexInPair % 2 === 0 ? 1 : -1;
          curveMag =
            Math.ceil((indexInPair + 1) / 2) *
            clamp(dist * 0.16, compact ? 7 * strokeUnit : 12 * strokeUnit, compact ? 18 * strokeUnit : 32 * strokeUnit);
        } else {
          curveSign = hashString(pairKey) % 2 === 0 ? 1 : -1;
          curveMag = clamp(dist * 0.11, 3.5 * strokeUnit, compact ? 11 * strokeUnit : 22 * strokeUnit);
        }

        const chordMidX = (from.x + to.x) / 2;
        const chordMidY = (from.y + to.y) / 2;
        const qx = chordMidX + nx * curveSign * curveMag;
        const qy = chordMidY + ny * curveSign * curveMag;

        // Trim start & end along the curve tangents so arrowheads land cleanly at the bubble rim.
        const tStartX = qx - from.x;
        const tStartY = qy - from.y;
        const tStartLen = Math.hypot(tStartX, tStartY) || 1;

        const tEndX = to.x - qx;
        const tEndY = to.y - qy;
        const tEndLen = Math.hypot(tEndX, tEndY) || 1;

        const fromRim =
          (from.isHub ? from.r * 1.12 : from.r + (from.isCreator ? 2.4 * strokeUnit : 0)) +
          1.4 * strokeUnit;
        const toRim =
          (to.isHub ? to.r * 1.12 : to.r + (to.isCreator ? 2.4 * strokeUnit : 0)) +
          (spec.directed ? (compact ? 4.4 : 6.2) * strokeUnit : 1.4 * strokeUnit);

        if (dist <= fromRim + toRim * 0.65) return null;

        const x1 = from.x + (tStartX / tStartLen) * fromRim;
        const y1 = from.y + (tStartY / tStartLen) * fromRim;
        const x2 = to.x - (tEndX / tEndLen) * toRim;
        const y2 = to.y - (tEndY / tEndLen) * toRim;

        // Exact Bezier midpoint at t = 0.5.
        const midX = 0.25 * x1 + 0.5 * qx + 0.25 * x2;
        const midY = 0.25 * y1 + 0.5 * qy + 0.25 * y2;

        const dimmed =
          highlightedSet !== null &&
          (!highlightedSet.has(edge.from) || !highlightedSet.has(edge.to));
        const touchesActive =
          activeAddress !== null && (edge.from === activeAddress || edge.to === activeAddress);
        const touchesSelected =
          selectedAddress !== null &&
          (edge.from === selectedAddress || edge.to === selectedAddress);

        let proof: string | null = null;
        if (hasInteraction && !dimmed && dist > 26 * strokeUnit) {
          const priority = touchesActive || touchesSelected;
          if (priority || activeProofCount < 6) {
            proof = formatEdgeProof(edge);
            if (proof) activeProofCount += 1;
          }
        }

        return {
          key: `${edge.from}-${edge.to}-${edge.kind}-${idx}`,
          d: `M ${round1(x1)} ${round1(y1)} Q ${round1(qx)} ${round1(qy)} ${round1(x2)} ${round1(y2)}`,
          midX: round1(midX),
          midY: round1(midY),
          spec,
          dimmed,
          emphasized: touchesActive || touchesSelected,
          proof,
        };
      })
      .filter((item): item is NonNullable<typeof item> => item !== null);
  }, [
    layout.edges,
    layout.byAddress,
    pairTotals,
    compact,
    strokeUnit,
    highlightedSet,
    activeAddress,
    selectedAddress,
    activeClusterId,
    focusClusterId,
  ]);

  const gridId = `cmg-grid-${uid}`;
  const gridStep = round1((compact ? 14 : 20) * baseUnit);
  const gradId = (tone: ToneId) => `cmg-grad-${tone}-${uid}`;
  const arrowId = (tone: "crimson" | "amber" | "bone", dim: boolean) =>
    `cmg-arrow-${tone}${dim ? "-dim" : ""}-${uid}`;

  const centerCrossX = baseBox.x + baseBox.w / 2;
  const centerCrossY = baseBox.y + baseBox.h / 2;
  const crossArm = (compact ? 6 : 11) * baseUnit;

  const canPan = !compact && Boolean(onPanChange);

  return (
    <svg
      ref={svgRef}
      viewBox={`${round1(viewX)} ${round1(viewY)} ${round1(viewW)} ${round1(viewH)}`}
      role="img"
      aria-label={`Holder bubble map with ${layout.nodes.length} wallets and ${layout.hulls.length} clusters`}
      className={`block size-full select-none bg-[#08080a] ${
        compact && onCompactClick
          ? "cursor-pointer"
          : canPan
            ? "cursor-grab active:cursor-grabbing"
            : ""
      }`}
      style={{ touchAction: compact ? "auto" : "none" }}
      onClick={(event) => {
        if (suppressClickRef.current) {
          suppressClickRef.current = false;
          return;
        }
        if (compact) {
          onCompactClick?.();
          return;
        }
        const target = event.target as Element;
        if (!target.closest("[data-graph-node]") && !target.closest("[data-graph-hull]")) {
          onSelectNode?.(null);
          onSelectCluster?.(null);
        }
      }}
      onPointerDown={(event) => {
        if (!canPan || event.button !== 0) return;
        const target = event.target as Element;
        if (target.closest("[data-graph-node]") || target.closest("[data-graph-hull]")) return;
        dragRef.current = {
          pointerId: event.pointerId,
          startX: event.clientX,
          startY: event.clientY,
          panX,
          panY,
          moved: false,
        };
      }}
      onPointerMove={(event) => {
        const drag = dragRef.current;
        if (!drag || !onPanChange) return;
        const dxPx = event.clientX - drag.startX;
        const dyPx = event.clientY - drag.startY;
        if (!drag.moved && Math.hypot(dxPx, dyPx) < 3) return;
        if (!drag.moved) {
          drag.moved = true;
          try {
            event.currentTarget.setPointerCapture(drag.pointerId);
          } catch {
            // Pointer capture may fail if pointer already released.
          }
        }
        const rect = event.currentTarget.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return;
        const dxWorld = dxPx * (viewW / rect.width);
        const dyWorld = dyPx * (viewH / rect.height);
        const maxPanX = baseBox.w * 0.65;
        const maxPanY = baseBox.h * 0.65;
        onPanChange({
          x: round1(clamp(drag.panX + dxWorld, -maxPanX, maxPanX)),
          y: round1(clamp(drag.panY + dyWorld, -maxPanY, maxPanY)),
        });
      }}
      onPointerUp={(event) => {
        const drag = dragRef.current;
        if (!drag) return;
        if (drag.moved) {
          suppressClickRef.current = true;
          try {
            event.currentTarget.releasePointerCapture(drag.pointerId);
          } catch {
            // Ignore release errors.
          }
        }
        dragRef.current = null;
      }}
      onPointerCancel={() => {
        dragRef.current = null;
      }}
      onPointerLeave={() => {
        if (!dragRef.current) onHoverNode?.(null);
      }}
    >
      <defs>
        {/* Tactical dot-matrix field */}
        <pattern id={gridId} width={gridStep} height={gridStep} patternUnits="userSpaceOnUse">
          <circle
            cx={round1(gridStep * 0.5)}
            cy={round1(gridStep * 0.5)}
            r={round2(0.85 * baseUnit)}
            fill="rgba(255, 255, 255, 0.045)"
          />
        </pattern>

        {/* Obsidian-tinted radial gradients per forensic role tone (depth without neon glow) */}
        {(Object.keys(TONE_VISUALS) as ToneId[]).map((tone) => {
          const v = TONE_VISUALS[tone];
          return (
            <radialGradient key={tone} id={gradId(tone)} cx="36%" cy="32%" r="68%">
              <stop offset="0%" stopColor={v.gradInner} />
              <stop offset="60%" stopColor={v.gradMid} />
              <stop offset="100%" stopColor={v.gradRim} />
            </radialGradient>
          );
        })}

        {/* Directional arrowheads per edge tone (active + dimmed) */}
        {(
          [
            ["crimson", "#ef4444", "rgba(239, 68, 68, 0.45)"],
            ["amber", "#f59e0b", "rgba(245, 158, 11, 0.45)"],
            ["bone", "#e5d8cf", "rgba(229, 216, 207, 0.45)"],
          ] as const
        ).map(([tone, solidColor, dimColor]) => (
          <g key={tone}>
            <marker
              id={arrowId(tone, false)}
              viewBox="0 0 8 8"
              refX={6.4}
              refY={4}
              markerWidth={compact ? 4.2 : 5.2}
              markerHeight={compact ? 4.2 : 5.2}
              markerUnits="strokeWidth"
              orient="auto"
            >
              <path d="M 0.5 1.2 L 7.2 4 L 0.5 6.8 L 1.8 4 Z" fill={solidColor} />
            </marker>
            <marker
              id={arrowId(tone, true)}
              viewBox="0 0 8 8"
              refX={6.4}
              refY={4}
              markerWidth={compact ? 4.2 : 5.2}
              markerHeight={compact ? 4.2 : 5.2}
              markerUnits="strokeWidth"
              orient="auto"
            >
              <path d="M 0.5 1.2 L 7.2 4 L 0.5 6.8 L 1.8 4 Z" fill={dimColor} />
            </marker>
          </g>
        ))}
      </defs>

      {/* Deep obsidian background + tactical dot grid */}
      <rect
        x={viewX - viewW * 0.5}
        y={viewY - viewH * 0.5}
        width={viewW * 2}
        height={viewH * 2}
        fill="#08080a"
        pointerEvents="none"
      />
      <rect
        x={viewX - viewW * 0.5}
        y={viewY - viewH * 0.5}
        width={viewW * 2}
        height={viewH * 2}
        fill={`url(#${gridId})`}
        pointerEvents="none"
      />

      {/* Subtle tactical center reticle */}
      <g pointerEvents="none" opacity={0.9}>
        <line
          x1={round1(centerCrossX - crossArm)}
          y1={round1(centerCrossY)}
          x2={round1(centerCrossX + crossArm)}
          y2={round1(centerCrossY)}
          stroke="rgba(255, 255, 255, 0.055)"
          strokeWidth={round2(0.8 * baseUnit)}
        />
        <line
          x1={round1(centerCrossX)}
          y1={round1(centerCrossY - crossArm)}
          x2={round1(centerCrossX)}
          y2={round1(centerCrossY + crossArm)}
          stroke="rgba(255, 255, 255, 0.055)"
          strokeWidth={round2(0.8 * baseUnit)}
        />
        {!compact && (
          <circle
            cx={round1(centerCrossX)}
            cy={round1(centerCrossY)}
            r={round1(Math.min(baseBox.w, baseBox.h) * 0.36)}
            fill="none"
            stroke="rgba(255, 255, 255, 0.028)"
            strokeWidth={round2(0.8 * baseUnit)}
            strokeDasharray={`${round1(3 * baseUnit)} ${round1(6 * baseUnit)}`}
          />
        )}
      </g>

      {/* Cluster aura contours (labels render on top layer after bubbles to avoid overlap) */}
      <g>
        {layout.hulls.map((hull) => {
          const visual = TONE_VISUALS[hull.tone];
          const isFocused =
            activeClusterId === hull.cluster.id || focusClusterId === hull.cluster.id;
          const isHighlighted =
            !highlightedSet ||
            isFocused ||
            hull.cluster.wallets.some((w) => highlightedSet.has(w)) ||
            (hull.cluster.root !== null && highlightedSet.has(hull.cluster.root));
          const isDimmed = !isHighlighted;
          const soloFocus = highlightedSet !== null && highlightedSet.size <= 1;

          return (
            <g
              key={`hull-${hull.cluster.id}`}
              data-graph-hull="true"
              className="cursor-pointer transition-opacity duration-150"
              style={{ opacity: isDimmed ? (soloFocus ? 0.55 : 0.42) : 1 }}
              onClick={(event) => {
                event.stopPropagation();
                if (compact) {
                  onCompactClick?.();
                  return;
                }
                onSelectCluster?.(activeClusterId === hull.cluster.id ? null : hull.cluster.id);
              }}
            >
              <circle
                cx={hull.cx}
                cy={hull.cy}
                r={hull.r}
                fill={visual.hullFill}
                fillOpacity={isFocused ? 0.095 : 0.06}
                stroke={isFocused ? visual.activeStroke : visual.stroke}
                strokeOpacity={isFocused ? 0.72 : 0.48}
                strokeWidth={round2((isFocused ? 1.45 : 1.05) * strokeUnit)}
                strokeDasharray={`${round1(4 * strokeUnit)} ${round1(3 * strokeUnit)}`}
              />
            </g>
          );
        })}
      </g>

      {/* Curved directional forensic edges */}
      <g pointerEvents="none">
        {edgeGeometries.map((edge) => {
          const soloFocus = highlightedSet !== null && highlightedSet.size <= 1;
          const strokeWidth = round2(
            (compact ? Math.max(1.05, edge.spec.width * 0.82) : edge.spec.width) *
              (edge.emphasized ? 1.2 : 1) *
              strokeUnit,
          );
          const dashArray = edge.spec.dash
            ? edge.spec.dash
                .split(" ")
                .map((n) => round1(Number(n) * strokeUnit))
                .join(" ")
            : undefined;
          const markerEnd = edge.spec.directed
            ? `url(#${arrowId(edge.spec.markerTone, edge.dimmed)})`
            : undefined;

          return (
            <path
              key={edge.key}
              d={edge.d}
              fill="none"
              stroke={edge.spec.stroke}
              strokeWidth={strokeWidth}
              strokeDasharray={dashArray}
              strokeLinecap="round"
              strokeOpacity={
                edge.dimmed ? (soloFocus ? 0.46 : 0.34) : edge.emphasized ? 0.96 : 0.8
              }
              markerEnd={markerEnd}
              className="transition-opacity duration-150"
            />
          );
        })}
      </g>

      {/* Holder bubbles & hub polygons */}
      <g>
        {orderedNodes.map((item) => {
          const { node, x, y, r, tone, isCreator, isHub, shortTag } = item;
          const visual = TONE_VISUALS[tone];
          const isDimmed = highlightedSet !== null && !highlightedSet.has(node.address);
          const soloFocus = highlightedSet !== null && highlightedSet.size <= 1;
          const isActive = activeAddress === node.address;
          const isSelected = selectedAddress === node.address;

          // Live rendered radius in CSS pixels for crisp typography gating (suppress illegible micro-labels).
          const visualR = r / viewUnit;
          const showPct = !isHub && visualR >= (compact ? 11.5 : 13.5);
          const showRoleTag = !isHub && Boolean(shortTag) && visualR >= (compact ? 16 : 18.5);
          const showHubTag = isHub && Boolean(shortTag) && visualR >= (compact ? 9.2 : 10);
          const showHubPct = isHub && safePct(node.pct) >= 0.1 && visualR >= 17;

          const baseStrokePx = isActive || isSelected ? (compact ? 1.7 : 2.0) : compact ? 1.25 : 1.55;
          const strokeWidth = round2(baseStrokePx * strokeUnit);
          const hubRadius = round1(r * 1.12);

          return (
            <g
              key={node.address}
              data-graph-node="true"
              role="button"
              tabIndex={compact ? -1 : 0}
              aria-label={describeNodeAria(item)}
              aria-pressed={!compact && isSelected}
              style={{ opacity: isDimmed ? (soloFocus ? 0.56 : 0.42) : 1 }}
              className="cursor-pointer outline-none transition-opacity duration-150"
              onPointerEnter={() => onHoverNode?.(node.address)}
              onPointerLeave={() => onHoverNode?.(null)}
              onFocus={() => onHoverNode?.(node.address)}
              onBlur={() => onHoverNode?.(null)}
              onClick={(event) => {
                event.stopPropagation();
                if (compact) {
                  onCompactClick?.();
                  return;
                }
                onSelectNode?.(selectedAddress === node.address ? null : node.address);
              }}
              onKeyDown={(event) => {
                if (event.key !== "Enter" && event.key !== " ") return;
                event.preventDefault();
                if (compact) {
                  onCompactClick?.();
                  return;
                }
                onSelectNode?.(selectedAddress === node.address ? null : node.address);
              }}
            >
              {/* Generous invisible hit area for tiny dust holders */}
              <circle
                cx={x}
                cy={y}
                r={round1(Math.max(r + 4 * viewUnit, (compact ? 10 : 13) * viewUnit))}
                fill="transparent"
              />

              {/* Hub dashed outer orbit ring */}
              {isHub && (
                <circle
                  cx={x}
                  cy={y}
                  r={round1(hubRadius + (compact ? 2.4 : 3.6) * strokeUnit)}
                  fill="none"
                  stroke={isCreator ? "#f7f4f3" : visual.stroke}
                  strokeWidth={round2(1.0 * strokeUnit)}
                  strokeOpacity={isActive || isSelected ? 0.9 : 0.52}
                  strokeDasharray={`${round1(2.5 * strokeUnit)} ${round1(2.2 * strokeUnit)}`}
                  pointerEvents="none"
                />
              )}

              {/* Creator crisp outer bone dashed ring */}
              {isCreator && !isHub && (
                <circle
                  cx={x}
                  cy={y}
                  r={round1(r + (compact ? 2.5 : 3.8) * strokeUnit)}
                  fill="none"
                  stroke="#f7f4f3"
                  strokeWidth={round2(1.1 * strokeUnit)}
                  strokeOpacity={0.82}
                  strokeDasharray={`${round1(3 * strokeUnit)} ${round1(2.2 * strokeUnit)}`}
                  pointerEvents="none"
                />
              )}

              {/* Active hover / locked selection semantic ring (restrained bone + role tint) */}
              {(isActive || isSelected) && (
                <>
                  <circle
                    cx={x}
                    cy={y}
                    r={round1((isHub ? hubRadius : r) + (compact ? 2.6 : 3.8) * strokeUnit)}
                    fill="none"
                    stroke={isSelected ? "#f7f4f3" : visual.activeStroke}
                    strokeWidth={round2((isSelected ? 1.5 : 1.1) * strokeUnit)}
                    strokeOpacity={isSelected ? 0.9 : 0.72}
                    pointerEvents="none"
                  />
                  {isSelected && (
                    <circle
                      cx={x}
                      cy={y}
                      r={round1((isHub ? hubRadius : r) + (compact ? 4.8 : 6.8) * strokeUnit)}
                      fill="none"
                      stroke={tone === "neutral" ? "#f7f4f3" : visual.activeStroke}
                      strokeWidth={round2(1.0 * strokeUnit)}
                      strokeOpacity={tone === "neutral" ? 0.24 : 0.36}
                      pointerEvents="none"
                    />
                  )}
                </>
              )}

              {/* Main silhouette: flat-top hexagon for Hub nodes, obsidian circle for Holder bubbles */}
              {isHub ? (
                <>
                  <polygon
                    points={hexPoints(x, y, hubRadius)}
                    fill={`url(#${gradId(tone)})`}
                    stroke={isActive || isSelected ? visual.activeStroke : visual.stroke}
                    strokeWidth={strokeWidth}
                    strokeLinejoin="miter"
                  />
                  {showHubTag && shortTag && (
                    <text
                      x={x}
                      y={showHubPct ? round1(y - r * 0.2) : y}
                      textAnchor="middle"
                      dominantBaseline="central"
                      fill="#f7f4f3"
                      fontSize={round2(
                        clamp(
                          visualR * (shortTag.length >= 4 ? 0.38 : 0.48),
                          compact ? 6.2 : 7.5,
                          compact ? 9 : 11,
                        ) * viewUnit,
                      )}
                      fontWeight={700}
                      letterSpacing="0.04em"
                      fontFamily='var(--font-bytes), "Red Hat Mono", ui-monospace, monospace'
                      pointerEvents="none"
                    >
                      {shortTag}
                    </text>
                  )}
                  {showHubPct && (
                    <text
                      x={x}
                      y={round1(y + r * 0.34)}
                      textAnchor="middle"
                      dominantBaseline="central"
                      fill={visual.tagFill}
                      fontSize={round2(clamp(visualR * 0.32, 6.2, 9) * viewUnit)}
                      fontWeight={600}
                      fontFamily='var(--font-bytes), "Red Hat Mono", ui-monospace, monospace'
                      style={{ fontVariantNumeric: "tabular-nums" }}
                      pointerEvents="none"
                    >
                      {formatBubblePct(node.pct, compact, visualR)}
                    </text>
                  )}
                </>
              ) : (
                <>
                  <circle
                    cx={x}
                    cy={y}
                    r={r}
                    fill={`url(#${gradId(tone)})`}
                    stroke={isActive || isSelected ? visual.activeStroke : visual.stroke}
                    strokeWidth={strokeWidth}
                  />
                  {/* Subtle inner specular rim on larger bubbles for instrument depth */}
                  {visualR >= 14 && (
                    <circle
                      cx={x}
                      cy={y}
                      r={round1(Math.max(1, r - 1.35 * strokeUnit))}
                      fill="none"
                      stroke="rgba(255, 255, 255, 0.085)"
                      strokeWidth={round2(0.75 * strokeUnit)}
                      pointerEvents="none"
                    />
                  )}
                  {showRoleTag && shortTag && (
                    <text
                      x={x}
                      y={round1(y - r * 0.25)}
                      textAnchor="middle"
                      dominantBaseline="central"
                      fill={visual.tagFill}
                      fontSize={round2(
                        clamp(visualR * 0.31, compact ? 6 : 6.8, compact ? 8.2 : 9.6) * viewUnit,
                      )}
                      fontWeight={700}
                      letterSpacing="0.05em"
                      fontFamily='var(--font-bytes), "Red Hat Mono", ui-monospace, monospace'
                      pointerEvents="none"
                    >
                      {shortTag}
                    </text>
                  )}
                  {showPct && (
                    <text
                      x={x}
                      y={showRoleTag ? round1(y + r * 0.25) : y}
                      textAnchor="middle"
                      dominantBaseline="central"
                      fill="#f7f4f3"
                      fontSize={round2(
                        clamp(
                          visualR * (showRoleTag ? 0.38 : 0.43),
                          compact ? 6.8 : 7.6,
                          compact ? 10.2 : 12.2,
                        ) * viewUnit,
                      )}
                      fontWeight={600}
                      fontFamily='var(--font-bytes), "Red Hat Mono", ui-monospace, monospace'
                      style={{ fontVariantNumeric: "tabular-nums" }}
                      pointerEvents="none"
                    >
                      {formatBubblePct(node.pct, compact, visualR)}
                    </text>
                  )}
                </>
              )}
            </g>
          );
        })}
      </g>

      {/* Top-layer collision-aware cluster hull readouts with opaque obsidian backing */}
      <g pointerEvents="none">
        {layout.hulls.map((hull) => {
          const visual = TONE_VISUALS[hull.tone];
          const isFocused =
            activeClusterId === hull.cluster.id || focusClusterId === hull.cluster.id;
          const isHighlighted =
            !highlightedSet ||
            isFocused ||
            hull.cluster.wallets.some((w) => highlightedSet.has(w)) ||
            (hull.cluster.root !== null && highlightedSet.has(hull.cluster.root));
          const isDimmed = !isHighlighted;
          const soloFocus = highlightedSet !== null && highlightedSet.size <= 1;
          const labelFontPx = compact ? 8.5 : 9.8;
          const labelFontSize = round2(labelFontPx * viewUnit);
          const extCluster = hull.cluster as ClusterExt;
          const labelText = compact
            ? formatShare(hull.cluster.totalPct)
            : `C${hull.index + 1} · ${formatShare(hull.cluster.totalPct)}${
                isFocused && extCluster.rootLabel ? ` · ${extCluster.rootLabel}` : ""
              }`;

          const charW = (compact ? 5.2 : 5.9) * viewUnit;
          const boxW = round1(labelText.length * charW + (compact ? 8 : 10) * viewUnit);
          const boxH = round1((compact ? 12 : 15) * viewUnit);

          // Sample 8 candidate perimeter angles to avoid overlapping any neighboring node bubble.
          const offsetR = hull.r + (compact ? 5.5 : 8) * viewUnit;
          const angles = [
            -Math.PI / 2,
            -Math.PI / 4,
            (-3 * Math.PI) / 4,
            Math.PI / 2,
            Math.PI / 4,
            (3 * Math.PI) / 4,
            0,
            Math.PI,
          ];
          const memberSet = new Set<string>(hull.cluster.wallets);
          if (hull.cluster.root) memberSet.add(hull.cluster.root);

          let bestX = hull.cx;
          let bestY = hull.cy - offsetR;
          let bestClearance = -Infinity;

          for (const theta of angles) {
            const cxCand = hull.cx + Math.cos(theta) * offsetR;
            const cyCand = hull.cy + Math.sin(theta) * offsetR;
            let minClear = Infinity;
            for (const other of layout.nodes) {
              if (memberSet.has(other.node.address)) continue;
              const dx = Math.max(0, Math.abs(other.x - cxCand) - boxW * 0.5);
              const dy = Math.max(0, Math.abs(other.y - cyCand) - boxH * 0.5);
              const d = Math.hypot(dx, dy) - other.r;
              if (d < minClear) minClear = d;
            }
            // Prefer top placement slightly on ties.
            const tieBias = theta === -Math.PI / 2 ? 2 * viewUnit : 0;
            if (minClear + tieBias > bestClearance) {
              bestClearance = minClear + tieBias;
              bestX = cxCand;
              bestY = cyCand;
            }
          }

          return (
            <g
              key={`hull-label-${hull.cluster.id}`}
              style={{ opacity: isDimmed ? (soloFocus ? 0.58 : 0.42) : 1 }}
              className="transition-opacity duration-150"
            >
              <rect
                x={round1(bestX - boxW / 2)}
                y={round1(bestY - boxH / 2)}
                width={boxW}
                height={boxH}
                rx={round1(3 * viewUnit)}
                fill="#08080a"
                fillOpacity={0.94}
                stroke={isFocused ? visual.activeStroke : visual.stroke}
                strokeOpacity={isFocused ? 0.78 : 0.45}
                strokeWidth={round2(0.85 * strokeUnit)}
              />
              <text
                x={round1(bestX)}
                y={round1(bestY)}
                textAnchor="middle"
                dominantBaseline="central"
                fill={isFocused ? "#f7f4f3" : visual.tagFill}
                fontSize={labelFontSize}
                fontWeight={600}
                fontFamily='var(--font-bytes), "Red Hat Mono", ui-monospace, monospace'
                style={{ fontVariantNumeric: "tabular-nums" }}
              >
                {labelText}
              </text>
            </g>
          );
        })}
      </g>

      {/* Active inline edge proof readouts in full mode (hover / selection only) */}
      {!compact && (
        <g pointerEvents="none">
          {edgeGeometries.map((edge) => {
            if (!edge.proof) return null;
            const fontSize = round2(9 * viewUnit);
            const charW = 5.6 * viewUnit;
            const boxW = round1(edge.proof.length * charW + 8 * viewUnit);
            const boxH = round1(14 * viewUnit);
            return (
              <g key={`proof-${edge.key}`}>
                <rect
                  x={round1(edge.midX - boxW / 2)}
                  y={round1(edge.midY - boxH / 2)}
                  width={boxW}
                  height={boxH}
                  rx={round1(2 * viewUnit)}
                  fill="#0d0d0e"
                  fillOpacity={0.94}
                  stroke={edge.spec.stroke}
                  strokeOpacity={0.5}
                  strokeWidth={round2(0.8 * viewUnit)}
                />
                <text
                  x={edge.midX}
                  y={edge.midY}
                  textAnchor="middle"
                  dominantBaseline="central"
                  fill="#f7f4f3"
                  fontSize={fontSize}
                  fontWeight={600}
                  fontFamily='var(--font-bytes), "Red Hat Mono", ui-monospace, monospace'
                  style={{ fontVariantNumeric: "tabular-nums" }}
                >
                  {edge.proof}
                </text>
              </g>
            );
          })}
        </g>
      )}
    </svg>
  );
}
