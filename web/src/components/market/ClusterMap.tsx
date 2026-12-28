"use client";

import {
  ArrowCounterClockwise,
  ArrowsOutSimple,
  Check,
  Copy,
  Funnel,
  MagnifyingGlassMinus,
  MagnifyingGlassPlus,
  X,
} from "@phosphor-icons/react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import type {
  ClusterKind,
  ForensicsCluster,
  ForensicsEdge,
  ForensicsNode,
  ForensicsReport,
  HolderRole,
} from "@/lib/forensics-read";
import { short } from "@/lib/format";
import { age, percent } from "@/lib/money";
import { Look, useCopy } from "./parts";

type FilterId = "all" | "bundlers" | "clusters" | "hidden" | "fresh";

type ToneId = "crimson" | "amber" | "bone" | "neutral";

type NodeTone = {
  id: ToneId;
  fill: string;
  stroke: string;
  textClass: string;
  swatch: string;
};

type PlacedNode = {
  node: ForensicsNode;
  x: number;
  y: number;
  r: number;
  tone: NodeTone;
  isCreator: boolean;
};

type ClusterHalo = {
  cluster: ForensicsCluster;
  cx: number;
  cy: number;
  r: number;
  tone: ToneId;
};

type LayoutResult = {
  nodes: PlacedNode[];
  byAddress: Map<string, PlacedNode>;
  halos: ClusterHalo[];
  edges: ForensicsEdge[];
  connected: Map<string, Set<string>>;
};

const GOLDEN_ANGLE = 2.399963229728653;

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

const VIEWBOX = {
  compact: { width: 320, height: 180 },
  full: { width: 680, height: 420 },
} as const;

const TONES: Record<ToneId, NodeTone> = {
  crimson: {
    id: "crimson",
    fill: "rgba(211, 32, 43, 0.34)",
    stroke: "#ef4444",
    textClass: "text-accent",
    swatch: "#ef4444",
  },
  amber: {
    id: "amber",
    fill: "rgba(217, 119, 6, 0.28)",
    stroke: "#f59e0b",
    textClass: "text-[#f59e0b]",
    swatch: "#f59e0b",
  },
  bone: {
    id: "bone",
    fill: "rgba(255, 244, 236, 0.14)",
    stroke: "#e5d8cf",
    textClass: "text-[#e5d8cf]",
    swatch: "#e5d8cf",
  },
  neutral: {
    id: "neutral",
    fill: "rgba(255, 255, 255, 0.06)",
    stroke: "rgba(255, 255, 255, 0.22)",
    textClass: "text-white/75",
    swatch: "rgba(255, 255, 255, 0.3)",
  },
};

const CLUSTER_KIND_LABEL: Record<ClusterKind, string> = {
  bundle: "Launch bundle",
  transfer: "Hidden transfer split",
  funder: "Shared funder",
  bridge: "Coordinated bridge",
};

const ROLE_LABEL: Record<HolderRole, string> = {
  creator: "Creator",
  bundler: "Block-0 bundler",
  delayed: "Delayed bundler",
  hidden: "Hidden split",
  cluster: "Cluster member",
  bridge: "Bridge / CEX burst",
  fresh: "Fresh wallet",
};

const ROLE_ORDER: readonly HolderRole[] = [
  "creator",
  "bundler",
  "delayed",
  "hidden",
  "cluster",
  "bridge",
  "fresh",
];

const FILTERS: readonly { id: FilterId; label: string }[] = [
  { id: "all", label: "All" },
  { id: "bundlers", label: "Bundlers" },
  { id: "clusters", label: "Clusters" },
  { id: "hidden", label: "Hidden splits" },
  { id: "fresh", label: "Fresh / Bridge" },
];

const LEGEND: readonly { label: string; color: string; bordered?: boolean }[] = [
  { label: "Bundler / Creator", color: "#ef4444" },
  { label: "Cluster / Split", color: "#f59e0b" },
  { label: "Fresh / Bridge", color: "#e5d8cf" },
  { label: "Unlinked", color: "rgba(255, 255, 255, 0.12)", bordered: true },
];

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function safePct(value: number): number {
  return Number.isFinite(value) && value > 0 ? Math.min(100, value) : 0;
}

/** Compact percentage readout for inside bubbles and tight rows. */
function formatShare(value: number): string {
  const n = safePct(value);
  if (n === 0) return "0%";
  if (n < 0.1) return "<0.1%";
  if (n >= 10) return `${n.toFixed(1)}%`;
  return percent(n, false);
}

/** Short label inside a bubble without overflowing the circle. */
function formatBubblePct(value: number, compact: boolean): string {
  const n = safePct(value);
  if (n < 0.1) return "<.1%";
  if (compact && n >= 10) return `${Math.round(n)}%`;
  return `${n.toFixed(1)}%`;
}

/** Resolves the dominant visual tone for a wallet based on its highest-priority forensic role. */
function nodeTone(node: ForensicsNode): NodeTone {
  const roles = node.roles;
  if (roles.includes("creator") || roles.includes("bundler") || roles.includes("delayed")) {
    return TONES.crimson;
  }
  if (roles.includes("hidden") || roles.includes("cluster") || node.clusterId !== null) {
    return TONES.amber;
  }
  if (roles.includes("bridge") || roles.includes("fresh")) {
    return TONES.bone;
  }
  return TONES.neutral;
}

function clusterTone(kind: ClusterKind): ToneId {
  if (kind === "bundle") return "crimson";
  if (kind === "transfer" || kind === "funder") return "amber";
  return "bone";
}

function primaryRoleText(node: ForensicsNode): string {
  for (const role of ROLE_ORDER) {
    if (node.roles.includes(role)) return ROLE_LABEL[role];
  }
  return node.clusterId !== null ? "Linked holder" : "Unlinked holder";
}

function roleSummary(node: ForensicsNode): string {
  const labels: string[] = [];
  for (const role of ROLE_ORDER) {
    if (node.roles.includes(role)) labels.push(ROLE_LABEL[role]);
  }
  if (!labels.length) return node.clusterId !== null ? "Linked holder" : "Unlinked holder";
  return labels.join(" · ");
}

function matchesFilter(node: ForensicsNode, filter: FilterId): boolean {
  if (filter === "all") return true;
  if (filter === "bundlers") {
    return (
      node.roles.includes("bundler") ||
      node.roles.includes("delayed") ||
      node.roles.includes("creator") ||
      node.slotDelta === 0
    );
  }
  if (filter === "clusters") {
    return node.clusterId !== null || node.roles.includes("cluster");
  }
  if (filter === "hidden") {
    return node.roles.includes("hidden") || (node.buys === 0 && node.receivedPct > 0);
  }
  return node.roles.includes("fresh") || node.roles.includes("bridge");
}

function edgeStyle(kind: ClusterKind): {
  stroke: string;
  strokeWidth: number;
  strokeDasharray?: string;
} {
  if (kind === "transfer") {
    return { stroke: "#ef4444", strokeWidth: 1.8 };
  }
  if (kind === "funder") {
    return { stroke: "#f59e0b", strokeWidth: 1.4, strokeDasharray: "4 3" };
  }
  if (kind === "bundle") {
    return { stroke: "#dc2626", strokeWidth: 1.5, strokeDasharray: "2 2" };
  }
  return { stroke: "#e5d8cf", strokeWidth: 1.35, strokeDasharray: "3 3" };
}

/** Deterministic string hash for stable tie-breaking angles. */
function hashString(input: string): number {
  let h = 2166136261;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/**
 * Pure deterministic clustered bubble layout with zero randomness and zero layout jitter.
 * Places detected clusters in separated orbital pockets (larger shares closer to each centroid),
 * arranges unlinked holders on an outer golden-angle spiral, and resolves overlaps over 24 passes.
 */
function computeLayout(report: ForensicsReport, compact: boolean): LayoutResult {
  const { width, height } = compact ? VIEWBOX.compact : VIEWBOX.full;
  const cx = width / 2;
  const cy = height / 2;
  const pad = compact ? 10 : 18;

  // Deduplicate nodes deterministically, preferring the largest reported share.
  const deduped = new Map<string, ForensicsNode>();
  for (const raw of report.nodes) {
    const existing = deduped.get(raw.address);
    if (!existing || safePct(raw.pct) > safePct(existing.pct)) {
      deduped.set(raw.address, raw);
    }
  }

  let workingNodes = [...deduped.values()].sort(
    (a, b) => safePct(b.pct) - safePct(a.pct) || a.address.localeCompare(b.address),
  );

  // In compact sidebar mode, preserve every clustered wallet and cap unlinked dust so circles stay crisp.
  if (compact && workingNodes.length > 46) {
    const linked = workingNodes.filter((n) => n.clusterId !== null || n.roles.length > 0);
    const linkedSet = new Set(linked.map((n) => n.address));
    const rest = workingNodes.filter((n) => !linkedSet.has(n.address));
    const limit = Math.max(46, linked.length);
    workingNodes = [...linked, ...rest.slice(0, Math.max(0, limit - linked.length))];
  }

  if (!workingNodes.length) {
    return {
      nodes: [],
      byAddress: new Map(),
      halos: [],
      edges: [],
      connected: new Map(),
    };
  }

  const minR = compact ? 4.2 : 6.8;
  const maxR = compact ? 20 : 35;
  const radiusGain = compact ? 3.1 : 5.5;
  const rawRadius = (pct: number) => clamp(minR + Math.sqrt(safePct(pct)) * radiusGain, minR, maxR);

  // Scale radii gently if the total bubble area is very dense for the viewport.
  const rawArea = workingNodes.reduce((sum, n) => {
    const r = rawRadius(n.pct);
    return sum + Math.PI * r * r;
  }, 0);
  const targetArea = width * height * (compact ? 0.3 : 0.34);
  const densityScale = rawArea > targetArea ? clamp(Math.sqrt(targetArea / rawArea), 0.72, 1) : 1;
  const nodeRadius = (pct: number) => Math.max(compact ? 3.4 : 5.4, rawRadius(pct) * densityScale);

  // Map clusters sorted by totalPct descending for deterministic orbital placement.
  const sortedClusters = [...report.clusters].sort(
    (a, b) => safePct(b.totalPct) - safePct(a.totalPct) || b.count - a.count || a.id - b.id,
  );

  const clusterMembership = new Map<number, ForensicsNode[]>();
  const clusterById = new Map<number, ForensicsCluster>();
  const assignedCluster = new Map<string, number>();

  for (const cluster of sortedClusters) {
    clusterById.set(cluster.id, cluster);
    clusterMembership.set(cluster.id, []);
  }

  // First honor explicit cluster.wallets, then node.clusterId.
  const nodeLookup = new Map(workingNodes.map((n) => [n.address, n]));
  for (const cluster of sortedClusters) {
    const members = clusterMembership.get(cluster.id)!;
    for (const wallet of cluster.wallets) {
      if (assignedCluster.has(wallet)) continue;
      const found = nodeLookup.get(wallet);
      if (found) {
        assignedCluster.set(wallet, cluster.id);
        members.push(found);
      }
    }
  }
  for (const node of workingNodes) {
    if (assignedCluster.has(node.address)) continue;
    if (node.clusterId !== null && clusterMembership.has(node.clusterId)) {
      assignedCluster.set(node.address, node.clusterId);
      clusterMembership.get(node.clusterId)!.push(node);
    }
  }

  const activeClusters = sortedClusters.filter((c) => (clusterMembership.get(c.id)?.length ?? 0) > 0);
  const unlinked = workingNodes.filter((n) => !assignedCluster.has(n.address));

  // Compute initial pocket centroids for each active cluster.
  const memberGap = compact ? 2.6 : 4.6;
  const crossGap = compact ? 5.2 : 10.5;

  type Pocket = {
    cluster: ForensicsCluster;
    x: number;
    y: number;
    pocketR: number;
    members: ForensicsNode[];
  };

  const pockets: Pocket[] = activeClusters.map((cluster, idx) => {
    const members = [...(clusterMembership.get(cluster.id) ?? [])].sort((a, b) => {
      const aRoot = a.address === cluster.root ? 1 : 0;
      const bRoot = b.address === cluster.root ? 1 : 0;
      if (aRoot !== bRoot) return bRoot - aRoot;
      const aCreator = a.roles.includes("creator") ? 1 : 0;
      const bCreator = b.roles.includes("creator") ? 1 : 0;
      if (aCreator !== bCreator) return bCreator - aCreator;
      return safePct(b.pct) - safePct(a.pct) || a.address.localeCompare(b.address);
    });

    const area = members.reduce((sum, n) => {
      const r = nodeRadius(n.pct) + memberGap * 0.65;
      return sum + Math.PI * r * r;
    }, 0);
    const pocketR = Math.sqrt(area / Math.PI) * 1.18 + (compact ? 6 : 12);

    let px = cx;
    let py = cy;
    const total = activeClusters.length;

    if (total === 1) {
      px = cx;
      py = cy;
    } else if (total === 2) {
      const sign = idx === 0 ? -1 : 1;
      px = cx + sign * width * 0.2;
      py = cy + sign * height * 0.04;
    } else if (total === 3) {
      const coords: [number, number][] = [
        [cx - width * 0.21, cy - height * 0.11],
        [cx + width * 0.21, cy - height * 0.08],
        [cx, cy + height * 0.21],
      ];
      [px, py] = coords[idx];
    } else {
      const angle = -Math.PI * 0.78 + (idx / total) * Math.PI * 2;
      const ringScale = total >= 6 && idx % 2 === 1 ? 0.72 : 1;
      px = cx + Math.cos(angle) * width * 0.27 * ringScale;
      py = cy + Math.sin(angle) * height * 0.25 * ringScale;
    }

    return { cluster, x: px, y: py, pocketR, members };
  });

  // Separate cluster pockets deterministically so cluster islands never overlap.
  const pocketPad = compact ? 14 : 26;
  for (let step = 0; step < 14; step++) {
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
        const needed = a.pocketR + b.pocketR + (compact ? 6 : 14);
        if (dist < needed) {
          const push = (needed - dist) * 0.5;
          const ux = dx / dist;
          const uy = dy / dist;
          a.x -= ux * push;
          a.y -= uy * push;
          b.x += ux * push;
          b.y += uy * push;
        }
      }
    }
    for (const p of pockets) {
      const boundR = Math.min(p.pocketR * 0.75, width * 0.26, height * 0.28);
      p.x = clamp(p.x, pocketPad + boundR, width - pocketPad - boundR);
      p.y = clamp(p.y, pocketPad + boundR, height - pocketPad - boundR);
    }
  }

  type Body = {
    node: ForensicsNode;
    x: number;
    y: number;
    anchorX: number;
    anchorY: number;
    r: number;
    clusterId: number | null;
    tone: NodeTone;
    isCreator: boolean;
  };

  const bodies: Body[] = [];

  // Place clustered members in tight orbits around their cluster centroid.
  for (const pocket of pockets) {
    const baseAngle = (hashString(String(pocket.cluster.id)) % 360) * (Math.PI / 180);
    const centerR = pocket.members[0] ? nodeRadius(pocket.members[0].pct) : minR;

    pocket.members.forEach((member, idx) => {
      const r = nodeRadius(member.pct);
      let x = pocket.x;
      let y = pocket.y;
      if (idx > 0) {
        const theta = baseAngle + idx * GOLDEN_ANGLE;
        const orbit = centerR + r + memberGap + Math.sqrt(idx - 1) * (compact ? 6.5 : 12.5);
        x = pocket.x + Math.cos(theta) * orbit;
        y = pocket.y + Math.sin(theta) * orbit * 0.92;
      }
      bodies.push({
        node: member,
        x: clamp(x, pad + r, width - pad - r),
        y: clamp(y, pad + r, height - pad - r),
        anchorX: pocket.x,
        anchorY: pocket.y,
        r,
        clusterId: pocket.cluster.id,
        tone: nodeTone(member),
        isCreator: member.roles.includes("creator"),
      });
    });
  }

  // Place unlinked holders using a deterministic golden-angle spiral (perimeter if clusters exist, centered otherwise).
  const hasClusters = pockets.length > 0;
  const unlinkedCount = Math.max(unlinked.length, 1);

  unlinked.forEach((member, idx) => {
    const r = nodeRadius(member.pct);
    const t = (idx + 0.5) / unlinkedCount;
    const theta = idx * GOLDEN_ANGLE + 0.35;

    let x: number;
    let y: number;
    if (hasClusters) {
      const rx = width * (0.36 + 0.1 * Math.sqrt(t));
      const ry = height * (0.35 + 0.1 * Math.sqrt(t));
      x = cx + Math.cos(theta) * rx;
      y = cy + Math.sin(theta) * ry;
    } else {
      const radial = Math.sqrt(t);
      x = cx + Math.cos(theta) * radial * (width * 0.42);
      y = cy + Math.sin(theta) * radial * (height * 0.41);
    }

    const clampedX = clamp(x, pad + r, width - pad - r);
    const clampedY = clamp(y, pad + r, height - pad - r);
    bodies.push({
      node: member,
      x: clampedX,
      y: clampedY,
      anchorX: clampedX,
      anchorY: clampedY,
      r,
      clusterId: null,
      tone: nodeTone(member),
      isCreator: member.roles.includes("creator"),
    });
  });

  // 24 deterministic collision-relaxation iterations: first 20 include gentle cohesion, final 4 pure overlap separation.
  for (let iter = 0; iter < 24; iter++) {
    if (iter < 20) {
      for (const b of bodies) {
        if (b.clusterId !== null) {
          b.x += (b.anchorX - b.x) * 0.045;
          b.y += (b.anchorY - b.y) * 0.045;
        } else if (hasClusters) {
          b.x += (b.anchorX - b.x) * 0.015;
          b.y += (b.anchorY - b.y) * 0.015;
        }
      }
    }

    for (let i = 0; i < bodies.length; i++) {
      for (let j = i + 1; j < bodies.length; j++) {
        const a = bodies[i];
        const b = bodies[j];
        const sameCluster = a.clusterId !== null && a.clusterId === b.clusterId;
        const needed = a.r + b.r + (sameCluster ? memberGap : crossGap);

        let dx = b.x - a.x;
        let dy = b.y - a.y;
        let dist = Math.hypot(dx, dy);

        if (dist < 0.001) {
          const fallback = (i * 31 + j * 17) * GOLDEN_ANGLE;
          dx = Math.cos(fallback);
          dy = Math.sin(fallback);
          dist = 1;
        }

        if (dist < needed) {
          const overlap = needed - dist;
          const ux = dx / dist;
          const uy = dy / dist;
          // Heavier (larger share) bubbles move slightly less to keep whales steady.
          const weightA = b.r / (a.r + b.r);
          const weightB = a.r / (a.r + b.r);
          const factor = iter < 20 ? 0.54 : 0.6;
          a.x -= ux * overlap * weightA * factor;
          a.y -= uy * overlap * weightA * factor;
          b.x += ux * overlap * weightB * factor;
          b.y += uy * overlap * weightB * factor;
        }
      }
    }

    for (const b of bodies) {
      b.x = clamp(b.x, pad + b.r, width - pad - b.r);
      b.y = clamp(b.y, pad + b.r, height - pad - b.r);
    }
  }

  const placed: PlacedNode[] = bodies.map((b) => ({
    node: b.node,
    x: Math.round(b.x * 10) / 10,
    y: Math.round(b.y * 10) / 10,
    r: Math.round(b.r * 10) / 10,
    tone: b.tone,
    isCreator: b.isCreator,
  }));

  const byAddress = new Map(placed.map((p) => [p.node.address, p]));

  // Keep only edges whose endpoints exist in the placed node set.
  const validEdges = report.edges.filter(
    (edge) => edge.from !== edge.to && byAddress.has(edge.from) && byAddress.has(edge.to),
  );

  // Build connected component sets using both cluster membership and direct edges.
  const adjacency = new Map<string, Set<string>>();
  for (const p of placed) {
    adjacency.set(p.node.address, new Set([p.node.address]));
  }
  for (const edge of validEdges) {
    adjacency.get(edge.from)?.add(edge.to);
    adjacency.get(edge.to)?.add(edge.from);
  }
  for (const cluster of activeClusters) {
    const members = (clusterMembership.get(cluster.id) ?? []).filter((m) => byAddress.has(m.address));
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
    const component = new Set<string>();
    const queue = [p.node.address];
    component.add(p.node.address);
    while (queue.length > 0) {
      const current = queue.shift()!;
      for (const next of adjacency.get(current) ?? []) {
        if (!component.has(next)) {
          component.add(next);
          queue.push(next);
        }
      }
    }
    for (const member of component) {
      connected.set(member, component);
    }
  }

  // Compute enclosing orbital halo for each multi-node cluster from final relaxed coordinates.
  const halos: ClusterHalo[] = [];
  for (const cluster of activeClusters) {
    const members = (clusterMembership.get(cluster.id) ?? [])
      .map((m) => byAddress.get(m.address))
      .filter((m): m is PlacedNode => Boolean(m));
    if (members.length < 2) continue;

    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const m of members) {
      if (m.x - m.r < minX) minX = m.x - m.r;
      if (m.x + m.r > maxX) maxX = m.x + m.r;
      if (m.y - m.r < minY) minY = m.y - m.r;
      if (m.y + m.r > maxY) maxY = m.y + m.r;
    }
    const hcx = (minX + maxX) / 2;
    const hcy = (minY + maxY) / 2;
    let maxDist = 0;
    for (const m of members) {
      const d = Math.hypot(m.x - hcx, m.y - hcy) + m.r;
      if (d > maxDist) maxDist = d;
    }

    halos.push({
      cluster,
      cx: Math.round(hcx * 10) / 10,
      cy: Math.round(hcy * 10) / 10,
      r: Math.round((maxDist + (compact ? 4.5 : 9)) * 10) / 10,
      tone: clusterTone(cluster.kind),
    });
  }

  return { nodes: placed, byAddress, halos, edges: validEdges, connected };
}

/** Interactive holder cluster & funding graph in compact sidebar or full workbench mode. */
export function ClusterMap({
  report,
  compact = false,
  onPick,
  onOpenClusters,
}: {
  report: ForensicsReport | null;
  compact?: boolean;
  onPick?: (wallet: string) => void;
  onOpenClusters?: () => void;
}) {
  const uid = useId().replace(/:/g, "");
  const [filter, setFilter] = useState<FilterId>("all");
  const [hoveredWallet, setHoveredWallet] = useState<string | null>(null);
  const [selectedWallet, setSelectedWallet] = useState<string | null>(null);
  const [hoveredClusterId, setHoveredClusterId] = useState<number | null>(null);
  const [selectedClusterId, setSelectedClusterId] = useState<number | null>(null);
  const [nowSec, setNowSec] = useState<number | null>(null);

  // Subtle zoom & pan state for full mode only.
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const dragOrigin = useRef<{ x: number; y: number; panX: number; panY: number } | null>(null);

  useEffect(() => {
    setNowSec(Math.floor(Date.now() / 1000));
    const timer = setInterval(() => setNowSec(Math.floor(Date.now() / 1000)), 30_000);
    return () => clearInterval(timer);
  }, []);

  const layout = useMemo(
    () => (report ? computeLayout(report, compact) : null),
    [report, compact],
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

  // Resolve valid selections against the latest report without stale pointers.
  const lockedNode = selectedWallet && layout ? layout.byAddress.get(selectedWallet)?.node ?? null : null;
  const hoverNode = hoveredWallet && layout ? layout.byAddress.get(hoveredWallet)?.node ?? null : null;
  const activeNode = hoverNode ?? lockedNode;

  const activeClusterId =
    hoveredClusterId !== null && clusterById.has(hoveredClusterId)
      ? hoveredClusterId
      : selectedClusterId !== null && clusterById.has(selectedClusterId)
        ? selectedClusterId
        : null;

  // Determine the exact highlighted wallet set (hover > locked wallet > hovered/locked cluster > active filter).
  const highlightedSet = useMemo<Set<string> | null>(() => {
    if (!layout) return null;

    if (hoverNode) {
      return layout.connected.get(hoverNode.address) ?? new Set([hoverNode.address]);
    }
    if (hoveredClusterId !== null && clusterById.has(hoveredClusterId)) {
      const entry = clusterById.get(hoveredClusterId)!;
      const set = new Set<string>(entry.cluster.wallets);
      for (const p of layout.nodes) {
        if (p.node.clusterId === hoveredClusterId) set.add(p.node.address);
      }
      return set;
    }
    if (lockedNode) {
      return layout.connected.get(lockedNode.address) ?? new Set([lockedNode.address]);
    }
    if (selectedClusterId !== null && clusterById.has(selectedClusterId)) {
      const entry = clusterById.get(selectedClusterId)!;
      const set = new Set<string>(entry.cluster.wallets);
      for (const p of layout.nodes) {
        if (p.node.clusterId === selectedClusterId) set.add(p.node.address);
      }
      return set;
    }
    if (!compact && filter !== "all") {
      return new Set(layout.nodes.filter((p) => matchesFilter(p.node, filter)).map((p) => p.node.address));
    }
    return null;
  }, [layout, hoverNode, hoveredClusterId, lockedNode, selectedClusterId, compact, filter, clusterById]);

  const filterCounts = useMemo<Record<FilterId, number>>(() => {
    if (!report) return { all: 0, bundlers: 0, clusters: 0, hidden: 0, fresh: 0 };
    const nodes = report.nodes;
    return {
      all: nodes.length,
      bundlers: nodes.filter((n) => matchesFilter(n, "bundlers")).length,
      clusters: nodes.filter((n) => matchesFilter(n, "clusters")).length,
      hidden: nodes.filter((n) => matchesFilter(n, "hidden")).length,
      fresh: nodes.filter((n) => matchesFilter(n, "fresh")).length,
    };
  }, [report]);

  // Deduplicate parallel edges so multiple edge types between two wallets arc slightly apart.
  const pairTotals = useMemo(() => {
    const counts = new Map<string, number>();
    if (!layout) return counts;
    for (const e of layout.edges) {
      const pair = e.from < e.to ? `${e.from}:${e.to}` : `${e.to}:${e.from}`;
      counts.set(pair, (counts.get(pair) ?? 0) + 1);
    }
    return counts;
  }, [layout]);

  const { width, height } = compact ? VIEWBOX.compact : VIEWBOX.full;
  const gridPatternId = `cluster-dots-${uid}`;
  const arrowMarkerId = `cluster-arrow-${uid}`;
  const arrowDimMarkerId = `cluster-arrow-dim-${uid}`;

  const resetView = () => {
    setZoom(1);
    setPan({ x: 0, y: 0 });
  };

  const adjustZoom = (delta: number) => {
    setZoom((current) => {
      const next = clamp(Math.round((current + delta) * 100) / 100, 1, 2.4);
      if (next === 1) setPan({ x: 0, y: 0 });
      return next;
    });
  };

  // Loading state
  if (report === null) {
    if (compact) {
      return (
        <div className="overflow-hidden border-t border-white/10 bg-ink">
          <div className="relative flex h-[176px] flex-col items-center justify-center gap-2.5 px-4 text-center">
            <DotField patternId={gridPatternId} width={320} height={180} />
            <span
              aria-hidden
              className="relative size-6 rounded-full border border-blood/70 bg-blood/15 motion-safe:animate-pulse"
            />
            <p className="relative text-[13px] text-white/55">
              Scanning holder funding &amp; bundle graph…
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
        <p className="relative text-[15px] text-white/60">
          Scanning holder funding &amp; bundle graph…
        </p>
      </div>
    );
  }

  // Empty state
  if (!layout || layout.nodes.length === 0) {
    if (compact) {
      return (
        <div className="overflow-hidden border-t border-white/10 bg-ink">
          <div className="relative flex h-[176px] items-center justify-center px-4 text-center">
            <DotField patternId={gridPatternId} width={320} height={180} />
            <p className="relative text-[13px] text-white/45">No holder cluster data yet.</p>
          </div>
        </div>
      );
    }
    return (
      <div className="relative flex min-h-[420px] flex-1 items-center justify-center bg-ink px-6 text-center">
        <DotField patternId={gridPatternId} width={680} height={420} />
        <p className="relative text-[15px] text-white/55">No holder cluster data yet.</p>
      </div>
    );
  }

  // Compute SVG graph element (shared between compact and full mode).
  const pairCursor = new Map<string, number>();

  const renderGraphSvg = () => {
    const viewW = width / zoom;
    const viewH = height / zoom;
    const minX = clamp((width - viewW) / 2 - pan.x, 0, width - viewW);
    const minY = clamp((height - viewH) / 2 - pan.y, 0, height - viewH);
    const viewBox = compact ? `0 0 ${width} ${height}` : `${minX} ${minY} ${viewW} ${viewH}`;
    const labelThreshold = compact ? 13 : 15;

    return (
      <svg
        viewBox={viewBox}
        role="img"
        aria-label={`Holder cluster map with ${layout.nodes.length} wallets and ${clusters.length} detected clusters`}
        className={`block size-full select-none ${compact && onOpenClusters ? "cursor-pointer" : zoom > 1 ? "cursor-grab active:cursor-grabbing" : ""}`}
        onClick={(event) => {
          if (compact) {
            onOpenClusters?.();
            return;
          }
          if (event.target === event.currentTarget) {
            setSelectedWallet(null);
            setSelectedClusterId(null);
          }
        }}
        onPointerDown={(event) => {
          if (compact || zoom <= 1) return;
          if ((event.target as Element).closest("[data-cluster-node]")) return;
          dragOrigin.current = { x: event.clientX, y: event.clientY, panX: pan.x, panY: pan.y };
        }}
        onPointerMove={(event) => {
          if (!dragOrigin.current) return;
          const dx = (event.clientX - dragOrigin.current.x) / zoom;
          const dy = (event.clientY - dragOrigin.current.y) / zoom;
          const maxPanX = (width - width / zoom) / 2;
          const maxPanY = (height - height / zoom) / 2;
          setPan({
            x: clamp(dragOrigin.current.panX + dx, -maxPanX, maxPanX),
            y: clamp(dragOrigin.current.panY + dy, -maxPanY, maxPanY),
          });
        }}
        onPointerUp={() => {
          dragOrigin.current = null;
        }}
        onPointerLeave={() => {
          dragOrigin.current = null;
          setHoveredWallet(null);
        }}
      >
        <defs>
          <pattern
            id={gridPatternId}
            width={compact ? 16 : 20}
            height={compact ? 16 : 20}
            patternUnits="userSpaceOnUse"
          >
            <circle cx={1} cy={1} r={0.9} fill="rgba(255, 255, 255, 0.06)" />
          </pattern>
          <marker
            id={arrowMarkerId}
            viewBox="0 0 8 8"
            refX={6.5}
            refY={4}
            markerWidth={compact ? 4.5 : 6}
            markerHeight={compact ? 4.5 : 6}
            orient="auto"
          >
            <path d="M 0 1 L 7 4 L 0 7 z" fill="#ef4444" />
          </marker>
          <marker
            id={arrowDimMarkerId}
            viewBox="0 0 8 8"
            refX={6.5}
            refY={4}
            markerWidth={compact ? 4.5 : 6}
            markerHeight={compact ? 4.5 : 6}
            orient="auto"
          >
            <path d="M 0 1 L 7 4 L 0 7 z" fill="rgba(239, 68, 68, 0.25)" />
          </marker>
        </defs>

        <rect x={0} y={0} width={width} height={height} fill={`url(#${gridPatternId})`} pointerEvents="none" />

        {/* Subtle cluster orbital enclosures */}
        <g pointerEvents="none">
          {layout.halos.map((halo) => {
            const haloTone = TONES[halo.tone];
            const isHighlighted =
              !highlightedSet ||
              halo.cluster.wallets.some((w) => highlightedSet.has(w)) ||
              activeClusterId === halo.cluster.id;
            const isFocusedCluster = activeClusterId === halo.cluster.id;
            return (
              <circle
                key={`halo-${halo.cluster.id}`}
                cx={halo.cx}
                cy={halo.cy}
                r={halo.r}
                fill={
                  halo.tone === "crimson"
                    ? "rgba(211, 32, 43, 0.045)"
                    : halo.tone === "amber"
                      ? "rgba(217, 119, 6, 0.04)"
                      : "rgba(255, 244, 236, 0.025)"
                }
                stroke={haloTone.stroke}
                strokeOpacity={isFocusedCluster ? 0.45 : isHighlighted ? 0.18 : 0.05}
                strokeWidth={isFocusedCluster ? 1.2 : 0.9}
                strokeDasharray="3 4"
                className="transition-opacity duration-150"
              />
            );
          })}
        </g>

        {/* Forensic edges */}
        <g pointerEvents="none">
          {layout.edges.map((edge, idx) => {
            const from = layout.byAddress.get(edge.from);
            const to = layout.byAddress.get(edge.to);
            if (!from || !to) return null;

            const dx = to.x - from.x;
            const dy = to.y - from.y;
            const dist = Math.hypot(dx, dy);
            if (dist < 1) return null;

            const ux = dx / dist;
            const uy = dy / dist;
            const isTransfer = edge.kind === "transfer";
            const startOffset = from.r + 1.2;
            const endOffset = to.r + (isTransfer ? (compact ? 4.5 : 6) : 1.2);
            if (dist <= startOffset + endOffset) return null;

            const x1 = from.x + ux * startOffset;
            const y1 = from.y + uy * startOffset;
            const x2 = to.x - ux * endOffset;
            const y2 = to.y - uy * endOffset;

            const pairKey = edge.from < edge.to ? `${edge.from}:${edge.to}` : `${edge.to}:${edge.from}`;
            const totalInPair = pairTotals.get(pairKey) ?? 1;
            const indexInPair = pairCursor.get(pairKey) ?? 0;
            pairCursor.set(pairKey, indexInPair + 1);

            const style = edgeStyle(edge.kind);
            const dimmed =
              highlightedSet !== null &&
              (!highlightedSet.has(edge.from) || !highlightedSet.has(edge.to));
            const opacity = dimmed ? 0.22 : 0.88;
            const strokeWidth = compact ? Math.max(1, style.strokeWidth * 0.78) : style.strokeWidth;
            const markerEnd = isTransfer
              ? `url(#${dimmed ? arrowDimMarkerId : arrowMarkerId})`
              : undefined;

            if (totalInPair > 1) {
              const offsetSign = indexInPair % 2 === 0 ? 1 : -1;
              const curveOffset = offsetSign * (compact ? 7 : 12) * Math.ceil((indexInPair + 1) / 2);
              const mx = (x1 + x2) / 2 - uy * curveOffset;
              const my = (y1 + y2) / 2 + ux * curveOffset;
              return (
                <path
                  key={`${edge.from}-${edge.to}-${edge.kind}-${idx}`}
                  d={`M ${x1} ${y1} Q ${mx} ${my} ${x2} ${y2}`}
                  fill="none"
                  stroke={style.stroke}
                  strokeWidth={strokeWidth}
                  strokeDasharray={style.strokeDasharray}
                  strokeOpacity={opacity}
                  markerEnd={markerEnd}
                  className="transition-opacity duration-150"
                />
              );
            }

            return (
              <line
                key={`${edge.from}-${edge.to}-${edge.kind}-${idx}`}
                x1={x1}
                y1={y1}
                x2={x2}
                y2={y2}
                stroke={style.stroke}
                strokeWidth={strokeWidth}
                strokeDasharray={style.strokeDasharray}
                strokeOpacity={opacity}
                markerEnd={markerEnd}
                className="transition-opacity duration-150"
              />
            );
          })}
        </g>

        {/* Holder bubbles */}
        <g>
          {layout.nodes.map((item) => {
            const { node, x, y, r, tone, isCreator } = item;
            const isDimmed = highlightedSet !== null && !highlightedSet.has(node.address);
            const isActive = activeNode?.address === node.address;
            const isLocked = lockedNode?.address === node.address;
            const showLabel = r >= labelThreshold;

            return (
              <g
                key={node.address}
                data-cluster-node="true"
                role="button"
                tabIndex={compact ? -1 : 0}
                aria-label={`${short(node.address, 4)}, ${formatShare(node.pct)} of supply, ${primaryRoleText(node)}`}
                aria-pressed={!compact && isLocked}
                style={{ opacity: isDimmed ? 0.22 : 1 }}
                className="cursor-pointer outline-none transition-opacity duration-150"
                onPointerEnter={() => setHoveredWallet(node.address)}
                onPointerLeave={() =>
                  setHoveredWallet((prev) => (prev === node.address ? null : prev))
                }
                onFocus={() => setHoveredWallet(node.address)}
                onBlur={() => setHoveredWallet((prev) => (prev === node.address ? null : prev))}
                onClick={(event) => {
                  event.stopPropagation();
                  if (compact) {
                    onOpenClusters?.();
                    return;
                  }
                  setSelectedClusterId(null);
                  setSelectedWallet((prev) => (prev === node.address ? null : node.address));
                }}
                onKeyDown={(event) => {
                  if (event.key !== "Enter" && event.key !== " ") return;
                  event.preventDefault();
                  if (compact) {
                    onOpenClusters?.();
                    return;
                  }
                  setSelectedClusterId(null);
                  setSelectedWallet((prev) => (prev === node.address ? null : node.address));
                }}
              >
                {/* Generous hit area for small holder circles */}
                <circle cx={x} cy={y} r={Math.max(r + 4, compact ? 9 : 12)} fill="transparent" />

                {/* Creator outer hairline ring */}
                {isCreator && (
                  <circle
                    cx={x}
                    cy={y}
                    r={r + (compact ? 2.4 : 3.6)}
                    fill="none"
                    stroke="#ff6f68"
                    strokeWidth={compact ? 0.9 : 1.15}
                    strokeOpacity={0.78}
                    pointerEvents="none"
                  />
                )}

                {/* Active hover / locked selection ring */}
                {(isActive || isLocked) && (
                  <circle
                    cx={x}
                    cy={y}
                    r={r + (compact ? 2.6 : 4)}
                    fill="none"
                    stroke="#f7f4f3"
                    strokeWidth={isLocked ? 1.6 : 1.2}
                    strokeOpacity={isLocked ? 0.95 : 0.7}
                    pointerEvents="none"
                  />
                )}

                {/* Main holder circle */}
                <circle
                  cx={x}
                  cy={y}
                  r={r}
                  fill={tone.fill}
                  stroke={tone.stroke}
                  strokeWidth={isActive ? (compact ? 1.6 : 2) : compact ? 1.15 : 1.45}
                />

                {/* Percentage readout inside larger bubbles */}
                {showLabel && (
                  <text
                    x={x}
                    y={y}
                    textAnchor="middle"
                    dominantBaseline="central"
                    fill="#f7f4f3"
                    fontSize={compact ? (r >= 17 ? 8.5 : 7.5) : r >= 25 ? 11 : 9.5}
                    fontWeight={600}
                    fontFamily="var(--font-bytes), ui-monospace, monospace"
                    pointerEvents="none"
                  >
                    {formatBubblePct(node.pct, compact)}
                  </text>
                )}
              </g>
            );
          })}
        </g>
      </svg>
    );
  };

  // COMPACT MODE (360px Safety sidebar card preview)
  if (compact) {
    const hoverTone = hoverNode ? nodeTone(hoverNode) : null;
    return (
      <div className="overflow-hidden border-t border-white/10 bg-ink">
        <div className="relative h-[176px] w-full">{renderGraphSvg()}</div>
        <div className="flex min-h-9 items-center justify-between gap-2 border-t border-white/10 bg-panel px-3 py-1.5 text-[13px]">
          <div className="min-w-0 flex-1 truncate tabular-nums">
            {hoverNode ? (
              <span className="text-white/85">
                <span className="font-mono text-[12px] text-white">{short(hoverNode.address, 3)}</span>
                <span className="mx-1.5 text-white/30">·</span>
                <span className="font-semibold text-white">{formatShare(hoverNode.pct)}</span>
                <span className="mx-1.5 text-white/30">·</span>
                <span className={hoverTone?.textClass ?? "text-white/65"}>
                  {primaryRoleText(hoverNode)}
                </span>
              </span>
            ) : clusters.length > 0 ? (
              <span className="text-white/65">
                <span className="font-semibold text-white">{clusters.length}</span>{" "}
                {clusters.length === 1 ? "cluster" : "clusters"}
                <span className="mx-1.5 text-white/30">·</span>
                <span className="font-semibold text-accent">{formatShare(report.clusteredPct)}</span>{" "}
                linked
              </span>
            ) : (
              <span className="text-white/55">
                <span className="font-semibold text-white">{layout.nodes.length}</span> holders mapped
                <span className="mx-1.5 text-white/30">·</span>
                No clusters
              </span>
            )}
          </div>
          {onOpenClusters && (
            <button
              type="button"
              onClick={onOpenClusters}
              className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-[7px] border border-white/15 bg-white/[0.06] px-2 text-[12px] font-semibold text-white/85 transition-colors hover:border-white/30 hover:bg-white/[0.12] hover:text-white"
            >
              Expand map
              <ArrowsOutSimple size={12} weight="bold" />
            </button>
          )}
        </div>
      </div>
    );
  }

  // FULL MODE (Clusters workbench tab)
  const selectedClusterEntry =
    activeClusterId !== null ? clusterById.get(activeClusterId) ?? null : null;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* Top toolbar: interactive filter buttons + bare legend */}
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-white/10 px-3 py-2.5 sm:px-4">
        <div
          role="group"
          aria-label="Filter holder clusters"
          className="flex max-w-full gap-0.5 overflow-x-auto rounded-[10px] bg-white/[0.08] p-[3px] [scrollbar-width:none]"
        >
          {FILTERS.map((item) => {
            const active = filter === item.id;
            const total = filterCounts[item.id];
            return (
              <button
                key={item.id}
                type="button"
                aria-pressed={active}
                onClick={() => {
                  setFilter(item.id);
                  setSelectedWallet(null);
                  setSelectedClusterId(null);
                }}
                className={`h-[30px] shrink-0 whitespace-nowrap rounded-[7px] px-2.5 text-[13px] font-semibold transition-colors ${
                  active ? "bg-blood text-white" : "text-white/65 hover:text-white"
                }`}
              >
                {item.label}
                {item.id !== "all" && total > 0 && (
                  <span className="ml-1.5 font-medium tabular-nums opacity-75">{total}</span>
                )}
              </button>
            );
          })}
        </div>

        {/* Bare legend: 8px square + plain text label */}
        <ul aria-label="Map legend" className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[13px] text-white/65">
          {LEGEND.map((item) => (
            <li key={item.label} className="flex items-center gap-1.5">
              <span
                aria-hidden
                className={`size-2 shrink-0 ${item.bordered ? "border border-white/30" : ""}`}
                style={{ backgroundColor: item.color }}
              />
              <span>{item.label}</span>
            </li>
          ))}
        </ul>
      </div>

      {/* Main split workbench */}
      <div className="grid min-h-0 flex-1 lg:grid-cols-[minmax(0,1fr)_320px]">
        {/* Left: Interactive SVG cluster canvas */}
        <div className="relative flex min-h-[420px] flex-col bg-ink">
          {/* Subtle top-left bare metrics strip */}
          <div className="pointer-events-none absolute left-3 top-2.5 z-10 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[12px] tabular-nums text-white/50 sm:left-4">
            <span>
              <span className="font-semibold text-white/85">{report.analyzedHolders || layout.nodes.length}</span>{" "}
              analyzed
            </span>
            <span aria-hidden className="text-white/20">·</span>
            <span>
              <span className="font-semibold text-white/85">{formatShare(report.clusteredPct)}</span>{" "}
              clustered
            </span>
            <span aria-hidden className="text-white/20">·</span>
            <span>
              <span className="font-semibold text-white/85">{layout.edges.length}</span>{" "}
              {layout.edges.length === 1 ? "link" : "links"}
            </span>
          </div>

          {/* Interactive zoom controls */}
          <div className="absolute right-3 top-2.5 z-10 flex items-center gap-1">
            <button
              type="button"
              onClick={() => adjustZoom(0.35)}
              disabled={zoom >= 2.4}
              aria-label="Zoom in"
              className="grid size-7 place-items-center rounded-[7px] border border-white/12 bg-panel/90 text-white/70 transition-colors hover:border-white/25 hover:text-white disabled:cursor-default disabled:opacity-35"
            >
              <MagnifyingGlassPlus size={14} weight="bold" />
            </button>
            <button
              type="button"
              onClick={() => adjustZoom(-0.35)}
              disabled={zoom <= 1}
              aria-label="Zoom out"
              className="grid size-7 place-items-center rounded-[7px] border border-white/12 bg-panel/90 text-white/70 transition-colors hover:border-white/25 hover:text-white disabled:cursor-default disabled:opacity-35"
            >
              <MagnifyingGlassMinus size={14} weight="bold" />
            </button>
            {zoom > 1 && (
              <button
                type="button"
                onClick={resetView}
                aria-label="Reset zoom"
                className="grid size-7 place-items-center rounded-[7px] border border-white/12 bg-panel/90 text-white/70 transition-colors hover:border-white/25 hover:text-white"
              >
                <ArrowCounterClockwise size={13} weight="bold" />
              </button>
            )}
          </div>

          <div className="min-h-[388px] flex-1">{renderGraphSvg()}</div>

          {/* Bare edge language key along canvas bottom */}
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-white/[0.07] bg-ink px-3 py-2 text-[12px] text-white/50 sm:px-4">
            <EdgeKeyLine color="#ef4444" label="Hidden transfer" arrow />
            <EdgeKeyLine color="#f59e0b" dash="4 3" label="Shared funder" />
            <EdgeKeyLine color="#dc2626" dash="2 2" label="Launch bundle" />
            <EdgeKeyLine color="#e5d8cf" dash="3 3" label="Bridge / CEX burst" />
          </div>
        </div>

        {/* Right: Hairline inspector & Cluster ledger */}
        <aside
          aria-label="Cluster inspector and ledger"
          className="flex min-h-0 flex-col border-t border-white/10 bg-panel lg:border-l lg:border-t-0"
        >
          {activeNode ? (
            <WalletInspector
              node={activeNode}
              locked={lockedNode?.address === activeNode.address}
              clusterEntry={
                activeNode.clusterId !== null
                  ? clusterById.get(activeNode.clusterId) ?? null
                  : null
              }
              nowSec={nowSec}
              onUnlock={() => setSelectedWallet(null)}
              onPick={onPick}
              onInspectAddress={(address) => {
                if (layout.byAddress.has(address)) {
                  setSelectedClusterId(null);
                  setSelectedWallet(address);
                }
              }}
              hasNode={(address) => layout.byAddress.has(address)}
            />
          ) : (
            <ForensicsSummary report={report} selectedCluster={selectedClusterEntry} />
          )}

          {/* Detected Clusters Ledger */}
          <div className="flex min-h-0 flex-1 flex-col border-t border-white/10">
            <div className="flex items-center justify-between gap-2 border-b border-white/[0.07] px-3.5 py-2.5 text-[13px]">
              <h3 className="font-semibold text-white">Detected clusters</h3>
              <span className="tabular-nums text-white/50">
                {clusters.length} · {formatShare(report.clusteredPct)}
              </span>
            </div>

            {clusters.length > 0 ? (
              <div className="min-h-0 flex-1 overflow-y-auto [scrollbar-width:thin]">
                <ul>
                  {clusters.map((cluster, idx) => {
                    const isSelected = selectedClusterId === cluster.id;
                    const isHovered = hoveredClusterId === cluster.id;
                    const tone = TONES[clusterTone(cluster.kind)];
                    const maxClusterPct = Math.max(clusters[0]?.totalPct ?? 1, 1);
                    const barWidth = clamp((safePct(cluster.totalPct) / maxClusterPct) * 100, 4, 100);
                    const subLabel =
                      cluster.label &&
                      cluster.label.toLowerCase() !== CLUSTER_KIND_LABEL[cluster.kind].toLowerCase()
                        ? cluster.label
                        : cluster.root
                          ? short(cluster.root, 4)
                          : null;

                    return (
                      <li key={cluster.id} className="border-b border-white/[0.06]">
                        <button
                          type="button"
                          aria-pressed={isSelected}
                          onPointerEnter={() => setHoveredClusterId(cluster.id)}
                          onPointerLeave={() =>
                            setHoveredClusterId((prev) => (prev === cluster.id ? null : prev))
                          }
                          onClick={() => {
                            setSelectedWallet(null);
                            setSelectedClusterId((prev) => (prev === cluster.id ? null : cluster.id));
                          }}
                          className={`relative block w-full px-3.5 py-2.5 text-left transition-colors ${
                            isSelected
                              ? "bg-white/[0.08]"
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
                          <div className="flex items-baseline justify-between gap-2 text-[13px]">
                            <span className="min-w-0 truncate font-semibold text-white">
                              Cluster #{idx + 1}
                              <span className="mx-1.5 font-normal text-white/30">·</span>
                              <span className={`font-medium ${tone.textClass}`}>
                                {CLUSTER_KIND_LABEL[cluster.kind]}
                              </span>
                            </span>
                            <span className="shrink-0 font-semibold tabular-nums text-white">
                              {formatShare(cluster.totalPct)}
                            </span>
                          </div>
                          <div className="mt-1 flex items-center justify-between gap-2 text-[12px] text-white/55">
                            <span className="truncate">
                              {cluster.count} {cluster.count === 1 ? "wallet" : "wallets"}
                              {subLabel && (
                                <>
                                  <span className="mx-1.5 text-white/25">·</span>
                                  <span className="font-mono text-[11px] text-white/60">{subLabel}</span>
                                </>
                              )}
                            </span>
                          </div>
                          <span aria-hidden className="mt-2 block h-[3px] w-full bg-white/[0.06]">
                            <span
                              className="block h-full transition-[width] duration-300"
                              style={{ width: `${barWidth}%`, backgroundColor: tone.stroke }}
                            />
                          </span>
                        </button>

                        {/* Member quick-pick rows when cluster is locked */}
                        {isSelected && cluster.wallets.length > 0 && (
                          <div className="border-t border-white/[0.05] bg-ink/55 px-3.5 py-1.5">
                            <ul className="divide-y divide-white/[0.05]">
                              {cluster.wallets.slice(0, 8).map((wallet) => {
                                const member = layout.byAddress.get(wallet)?.node;
                                return (
                                  <li key={wallet} className="flex h-7 items-center justify-between gap-2 text-[12px]">
                                    <button
                                      type="button"
                                      onPointerEnter={() => setHoveredWallet(wallet)}
                                      onPointerLeave={() =>
                                        setHoveredWallet((prev) => (prev === wallet ? null : prev))
                                      }
                                      onClick={() => setSelectedWallet(wallet)}
                                      className="min-w-0 truncate font-mono text-white/75 transition-colors hover:text-white hover:underline"
                                    >
                                      {short(wallet, 4)}
                                    </button>
                                    <span className="shrink-0 tabular-nums text-white/60">
                                      {member ? formatShare(member.pct) : "-"}
                                    </span>
                                  </li>
                                );
                              })}
                              {cluster.wallets.length > 8 && (
                                <li className="pt-1 text-[11px] text-white/40">
                                  +{cluster.wallets.length - 8} more in map
                                </li>
                              )}
                            </ul>
                          </div>
                        )}
                      </li>
                    );
                  })}
                </ul>
              </div>
            ) : (
              <p className="px-3.5 py-6 text-[13px] leading-relaxed text-white/45">
                No linked wallet clusters detected among analyzed holders.
              </p>
            )}
          </div>
        </aside>
      </div>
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

/** Bare edge style sample for the bottom canvas key. */
function EdgeKeyLine({
  color,
  dash,
  label,
  arrow = false,
}: {
  color: string;
  dash?: string;
  label: string;
  arrow?: boolean;
}) {
  return (
    <span className="inline-flex items-center gap-1.5">
      <svg aria-hidden width={18} height={8} viewBox="0 0 18 8" className="shrink-0">
        <line
          x1={0}
          y1={4}
          x2={arrow ? 13 : 18}
          y2={4}
          stroke={color}
          strokeWidth={1.6}
          strokeDasharray={dash}
        />
        {arrow && <path d="M 12 1.5 L 17.5 4 L 12 6.5 z" fill={color} />}
      </svg>
      <span>{label}</span>
    </span>
  );
}

/** Detailed single-wallet forensic readout in bare hairline rows. */
function WalletInspector({
  node,
  locked,
  clusterEntry,
  nowSec,
  onUnlock,
  onPick,
  onInspectAddress,
  hasNode,
}: {
  node: ForensicsNode;
  locked: boolean;
  clusterEntry: { cluster: ForensicsCluster; index: number } | null;
  nowSec: number | null;
  onUnlock: () => void;
  onPick?: (wallet: string) => void;
  onInspectAddress: (address: string) => void;
  hasNode: (address: string) => boolean;
}) {
  const [copied, copy] = useCopy(node.address);
  const tone = nodeTone(node);

  const slotText =
    node.slotDelta === null
      ? "-"
      : node.slotDelta === 0
        ? "Block 0 (launch bundle)"
        : node.roles.includes("delayed")
          ? `+${node.slotDelta} slots (delayed)`
          : `+${node.slotDelta} slots`;

  const buysText =
    node.buys === 0 && node.receivedPct > 0
      ? `0 (direct transfer ${formatShare(node.receivedPct)})`
      : node.receivedPct > 0
        ? `${node.buys} · received ${formatShare(node.receivedPct)} direct`
        : `${node.buys}`;

  const fundedSec =
    node.fundedAt === null
      ? null
      : node.fundedAt > 1e12
        ? Math.floor(node.fundedAt / 1000)
        : Math.floor(node.fundedAt);

  const walletAgeText =
    fundedSec !== null && nowSec !== null
      ? `${age(Math.max(0, nowSec - fundedSec))} ago${node.roles.includes("fresh") ? " (fresh)" : ""}`
      : node.roles.includes("fresh")
        ? "Fresh before launch"
        : "-";

  const funderIsMapped = node.funder ? hasNode(node.funder) : false;

  return (
    <div className="px-3.5 py-3">
      {/* Header: short address, Copy, Explorer, and unlock control */}
      <div className="flex items-center justify-between gap-1">
        <div className="flex min-w-0 items-center gap-0.5">
          <button
            type="button"
            onClick={copy}
            aria-label={copied ? "Copied wallet address" : `Copy wallet address ${node.address}`}
            className={`flex h-8 items-center gap-1.5 rounded-[8px] px-1.5 font-mono text-[14px] font-semibold transition-colors hover:bg-white/10 ${
              copied ? "text-accent" : "text-white"
            }`}
          >
            <span>{short(node.address, 4)}</span>
            {copied ? <Check size={14} weight="bold" /> : <Copy size={14} weight="bold" className="text-white/60" />}
          </button>
          <Look at={node.address} />
        </div>
        {locked && (
          <button
            type="button"
            onClick={onUnlock}
            aria-label="Clear wallet selection"
            className="grid size-7 shrink-0 place-items-center rounded-[7px] text-white/55 transition-colors hover:bg-white/10 hover:text-white"
          >
            <X size={14} weight="bold" />
          </button>
        )}
      </div>

      {/* Share & forensic roles in clean bare typography */}
      <div className="mt-1.5 flex items-baseline justify-between gap-2">
        <span title={roleSummary(node)} className={`truncate text-[13px] font-medium ${tone.textClass}`}>
          {roleSummary(node)}
        </span>
        <span className="shrink-0 text-[16px] font-semibold tabular-nums text-white">
          {formatShare(node.pct)}
        </span>
      </div>

      {/* Hairline forensic findings rows */}
      <dl className="mt-2.5 divide-y divide-white/[0.06] border-y border-white/10 text-[13px]">
        <FactRow
          name="Slot delta"
          valueClass={
            node.slotDelta === 0
              ? "text-accent font-semibold"
              : node.roles.includes("delayed")
                ? "text-[#f59e0b]"
                : undefined
          }
        >
          {slotText}
        </FactRow>
        <FactRow
          name="Buys"
          valueClass={node.buys === 0 && node.receivedPct > 0 ? "text-[#f59e0b]" : undefined}
        >
          {buysText}
        </FactRow>
        <FactRow name="Funded by">
          {node.funderLabel ? (
            <span title={node.funder ?? undefined}>
              {node.funderLabel}
              {node.funderKind && node.funderKind !== "wallet" && (
                <span className="ml-1 font-normal text-white/45">
                  · {node.funderKind === "cex" ? "CEX" : node.funderKind}
                </span>
              )}
            </span>
          ) : node.funder ? (
            funderIsMapped ? (
              <button
                type="button"
                onClick={() => onInspectAddress(node.funder!)}
                className="font-mono text-[12px] text-white/85 underline decoration-white/30 underline-offset-2 transition-colors hover:text-white"
              >
                {short(node.funder, 4)}
              </button>
            ) : (
              <span title={node.funder} className="font-mono text-[12px] text-white/80">
                {short(node.funder, 4)}
              </span>
            )
          ) : (
            <span className="font-normal text-white/35">-</span>
          )}
        </FactRow>
        <FactRow name="Wallet age">{walletAgeText}</FactRow>
        {clusterEntry && (
          <FactRow name="Cluster">
            <span className={TONES[clusterTone(clusterEntry.cluster.kind)].textClass}>
              #{clusterEntry.index + 1} · {CLUSTER_KIND_LABEL[clusterEntry.cluster.kind]}
            </span>
          </FactRow>
        )}
      </dl>

      {onPick && (
        <button
          type="button"
          onClick={() => onPick(node.address)}
          className="mt-3 flex h-9 w-full items-center justify-center gap-2 rounded-[9px] bg-blood px-3 text-[13px] font-semibold text-white transition-colors hover:bg-[#b51a24]"
        >
          <Funnel size={14} weight="bold" />
          Filter trades
        </button>
      )}
    </div>
  );
}

/** Bare 2x2 forensic overview shown in the inspector when no single wallet is focused. */
function ForensicsSummary({
  report,
  selectedCluster,
}: {
  report: ForensicsReport;
  selectedCluster: { cluster: ForensicsCluster; index: number } | null;
}) {
  const cells = [
    {
      label: "Block-0 bundlers",
      pct: report.block0Bundlers.pct,
      count: report.block0Bundlers.count,
      tone: report.block0Bundlers.pct > 0 ? "text-accent" : "text-white/75",
    },
    {
      label: "Hidden splits",
      pct: report.hiddenSplits.pct,
      count: report.hiddenSplits.count,
      tone: report.hiddenSplits.pct > 0 ? "text-[#f59e0b]" : "text-white/75",
    },
    {
      label: "Fresh wallets",
      pct: report.freshWallets.pct,
      count: report.freshWallets.count,
      tone: report.freshWallets.pct > 0 ? "text-[#e5d8cf]" : "text-white/75",
    },
    {
      label: "Bridge funded",
      pct: report.bridgeFunded.pct,
      count: report.bridgeFunded.count,
      tone: report.bridgeFunded.pct > 0 ? "text-[#e5d8cf]" : "text-white/75",
    },
  ];

  return (
    <div>
      <div className="flex items-center justify-between gap-2 border-b border-white/[0.07] px-3.5 py-2.5 text-[13px]">
        <span className="font-semibold text-white">
          {selectedCluster
            ? `Cluster #${selectedCluster.index + 1}`
            : "Holder forensics"}
        </span>
        <span className="text-[12px] text-white/45">
          {selectedCluster ? CLUSTER_KIND_LABEL[selectedCluster.cluster.kind] : "Hover any bubble"}
        </span>
      </div>
      <dl className="grid grid-cols-2 gap-px bg-white/[0.08]">
        {cells.map((cell) => (
          <div key={cell.label} className="bg-panel px-3.5 py-2.5">
            <dt className="text-[12px] text-white/50">{cell.label}</dt>
            <dd className="mt-0.5 flex items-baseline justify-between gap-1 tabular-nums">
              <span className={`text-[15px] font-semibold ${cell.tone}`}>
                {formatShare(cell.pct)}
              </span>
              <span className="text-[12px] text-white/45">{cell.count}w</span>
            </dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

/** One key/value hairline row inside the inspector. */
function FactRow({
  name,
  valueClass,
  children,
}: {
  name: string;
  valueClass?: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex min-h-8 items-center justify-between gap-3 py-1">
      <dt className="shrink-0 text-white/50">{name}</dt>
      <dd className={`min-w-0 truncate text-right font-medium tabular-nums text-white/85 ${valueClass ?? ""}`}>
        {children}
      </dd>
    </div>
  );
}
