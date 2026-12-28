"use client";

import type {
  ClusterKind,
  ForensicsBucket,
  ForensicsCluster,
  ForensicsEdge,
  ForensicsNode,
  ForensicsReport,
  FunderKind,
  HolderRole,
} from "./forensics-read";
import type { Market } from "./market";
import { isAddress, list, number, picture, record, share, text, whole } from "./market-read";
import { type Maker, type Pools, readPools } from "./more-read";
import { ourPools } from "./ours";
import { polled } from "./polled";

// Everything about a coin that its market does not tell. The visitor's browser asks for it, as long as somebody looks.

const POOLS = "https://api.geckoterminal.com/api/v2/networks/solana/tokens";

export type SafetyRisk = { name: string; says: string; bad: boolean };
export type SafetyReport = {
  score: number;
  locked: number | null;
  lockKind: "curve" | "burned" | "locked" | "unlocked" | null;
  mintable: boolean | null;
  freezable: boolean | null;
  mutable: boolean | null;
  transferFeePct: number | null;
  permanentDelegate: boolean;
  transferHook: boolean;
  top10Pct: number | null;
  top1Pct: number | null;
  devPct: number | null;
  snipersPct: number | null;
  lpMint: string | null;
  risks: SafetyRisk[];
  forensics: ForensicsReport | null;
};

const LOCK_KINDS = new Set<NonNullable<SafetyReport["lockKind"]>>(["curve", "burned", "locked", "unlocked"]);
const HOLDER_ROLES = new Set<HolderRole>(["creator", "bundler", "delayed", "hidden", "fresh", "bridge", "cluster"]);
const CLUSTER_KINDS = new Set<ClusterKind>(["bundle", "transfer", "funder", "bridge"]);
const FUNDER_KINDS = new Set<FunderKind>(["cex", "bridge", "mixer", "wallet"]);
const boolOrNull = (v: unknown): boolean | null => (typeof v === "boolean" ? v : null);
const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function readForensicsBucket(raw: unknown): ForensicsBucket | null {
  if (!isPlainObject(raw)) return null;
  const pct = share(raw.pct);
  const count = whole(raw.count);
  if (pct === null || count === null) return null;
  return {
    count,
    pct,
    wallets: list(raw.wallets).filter(isAddress).slice(0, 80),
  };
}

function readForensicsNode(raw: unknown): ForensicsNode | null {
  if (!isPlainObject(raw)) return null;
  const pct = share(raw.pct);
  if (!isAddress(raw.address) || pct === null) return null;
  const roles = list(raw.roles).filter(
    (role): role is HolderRole => typeof role === "string" && HOLDER_ROLES.has(role as HolderRole),
  );
  const clusterId =
    typeof raw.clusterId === "number" && Number.isInteger(raw.clusterId) && raw.clusterId >= 0
      ? raw.clusterId
      : null;
  const funderKind =
    typeof raw.funderKind === "string" && FUNDER_KINDS.has(raw.funderKind as FunderKind)
      ? (raw.funderKind as FunderKind)
      : null;
  const fundedAt =
    typeof raw.fundedAt === "number" && Number.isFinite(raw.fundedAt) && raw.fundedAt > 0
      ? Math.floor(raw.fundedAt)
      : null;
  const slotDelta =
    typeof raw.slotDelta === "number" && Number.isFinite(raw.slotDelta) && raw.slotDelta >= 0
      ? Math.floor(raw.slotDelta)
      : null;
  return {
    address: raw.address,
    pct,
    roles,
    clusterId,
    funder: isAddress(raw.funder) ? raw.funder : null,
    funderLabel: typeof raw.funderLabel === "string" ? text(raw.funderLabel, 60) || null : null,
    funderKind,
    fundedAt,
    slotDelta,
    buys: whole(raw.buys) ?? 0,
    receivedPct: share(raw.receivedPct) ?? 0,
  };
}

function readForensicsEdge(raw: unknown): ForensicsEdge | null {
  if (!isPlainObject(raw)) return null;
  if (!isAddress(raw.from) || !isAddress(raw.to) || raw.from === raw.to) return null;
  if (typeof raw.kind !== "string" || !CLUSTER_KINDS.has(raw.kind as ClusterKind)) return null;
  return {
    from: raw.from,
    to: raw.to,
    kind: raw.kind as ClusterKind,
    label: text(raw.label, 80),
  };
}

function readForensicsCluster(raw: unknown): ForensicsCluster | null {
  if (!isPlainObject(raw)) return null;
  if (typeof raw.id !== "number" || !Number.isInteger(raw.id) || raw.id < 0) return null;
  if (typeof raw.kind !== "string" || !CLUSTER_KINDS.has(raw.kind as ClusterKind)) return null;
  const totalPct = share(raw.totalPct);
  if (totalPct === null) return null;
  const wallets = list(raw.wallets).filter(isAddress).slice(0, 80);
  return {
    id: raw.id,
    kind: raw.kind as ClusterKind,
    label: text(raw.label, 80),
    root: isAddress(raw.root) ? raw.root : null,
    wallets,
    totalPct,
    count: whole(raw.count) ?? wallets.length,
  };
}

/** Validates and sanitizes an optional forensics payload so malformed JSON never crashes the UI. */
function readForensicsReport(raw: unknown): ForensicsReport | null {
  if (!isPlainObject(raw)) return null;
  if (!Array.isArray(raw.nodes) || !Array.isArray(raw.edges) || !Array.isArray(raw.clusters)) return null;

  const clusteredPct = share(raw.clusteredPct);
  const block0Bundlers = readForensicsBucket(raw.block0Bundlers);
  const delayedBundlers = readForensicsBucket(raw.delayedBundlers);
  const hiddenSplits = readForensicsBucket(raw.hiddenSplits);
  const freshWallets = readForensicsBucket(raw.freshWallets);
  const bridgeFunded = readForensicsBucket(raw.bridgeFunded);
  if (
    clusteredPct === null ||
    !block0Bundlers ||
    !delayedBundlers ||
    !hiddenSplits ||
    !freshWallets ||
    !bridgeFunded
  ) {
    return null;
  }

  const nodes = raw.nodes
    .map(readForensicsNode)
    .filter((node): node is ForensicsNode => node !== null)
    .slice(0, 60);

  const edges = raw.edges
    .map(readForensicsEdge)
    .filter((edge): edge is ForensicsEdge => edge !== null)
    .slice(0, 120);

  const clusters = raw.clusters
    .map(readForensicsCluster)
    .filter((cluster): cluster is ForensicsCluster => cluster !== null)
    .slice(0, 24);

  const birthSlotRaw = number(raw.birthSlot, 1);

  return {
    birthSlot: birthSlotRaw !== null ? Math.floor(birthSlotRaw) : null,
    analyzedHolders: whole(raw.analyzedHolders) ?? nodes.length,
    block0Bundlers,
    delayedBundlers,
    hiddenSplits,
    freshWallets,
    bridgeFunded,
    clusteredPct,
    clusters,
    nodes,
    edges,
  };
}

/** Parses an on-chain safety report returned by `/api/safety/[mint]`. */
export function readSafetyReport(raw: unknown): SafetyReport | null {
  if (typeof raw !== "object" || raw === null) return null;
  const data = record(raw);
  const score = number(data.score, 0, 100);
  if (score === null) return null;
  const lockKind =
    typeof data.lockKind === "string" && LOCK_KINDS.has(data.lockKind as NonNullable<SafetyReport["lockKind"]>)
      ? (data.lockKind as NonNullable<SafetyReport["lockKind"]>)
      : null;
  const risks = list(data.risks)
    .map(record)
    .flatMap((one): SafetyRisk[] => {
      const name = text(one.name, 80);
      return name ? [{ name, says: text(one.says, 240), bad: one.bad === true }] : [];
    })
    .slice(0, 12);
  return {
    score,
    locked: share(data.locked),
    lockKind,
    mintable: boolOrNull(data.mintable),
    freezable: boolOrNull(data.freezable),
    mutable: boolOrNull(data.mutable),
    transferFeePct: share(data.transferFeePct),
    permanentDelegate: data.permanentDelegate === true,
    transferHook: data.transferHook === true,
    top10Pct: share(data.top10Pct),
    top1Pct: share(data.top1Pct),
    devPct: share(data.devPct),
    snipersPct: share(data.snipersPct),
    lpMint: isAddress(data.lpMint) ? data.lpMint : null,
    risks,
    forensics: readForensicsReport(data.forensics),
  };
}

/** Parses creator launch history returned by `/api/maker/[wallet]`. */
function readMakerResponse(raw: unknown): Maker {
  const data = record(raw);
  const coins = list(data.coins).filter((one): one is Market => isAddress(record(one).mint));
  return {
    made: whole(data.made) ?? 0,
    bonded: whole(data.bonded) ?? 0,
    week: whole(data.week) ?? 0,
    coins,
  };
}

async function ask(url: string): Promise<unknown> {
  const answer = await fetch(url, { signal: AbortSignal.timeout(10_000) });
  if (!answer.ok) throw new Error(`${url} says ${answer.status}`);
  return answer.json();
}

/** Something about one address that is asked for again now and then. Null until it is here. */
function about<T>(every: number, read: (address: string) => Promise<T>) {
  const reader = polled<T | null>(every, null, async (address) => {
    const came = isAddress(address) ? await read(address) : null;
    return () => came;
  });
  return (address: string | null): T | null => reader.use(address ?? "");
}

export const usePoolsOf = about<Pools>(45_000, async (mint) => {
  const ours = await ourPools(mint);
  if (ours) return ours;
  return readPools(mint, await ask(`${POOLS}/${mint}/pools?page=1&include=base_token,quote_token,dex`));
});

/** On-chain safety analysis for a mint from our own `/api/safety/[mint]` route. */
export const useChecked = about<SafetyReport | null>(120_000, async (mint) => {
  const answer = await fetch(`/api/safety/${mint}`, { signal: AbortSignal.timeout(12_000) });
  if (answer.status === 404) return null;
  if (!answer.ok) throw new Error(`/api/safety/${mint} says ${answer.status}`);
  return readSafetyReport(await answer.json());
});

/** What else a wallet has launched, from our own `/api/maker/[wallet]` route. */
export const useMaker = about<Maker | null>(60_000, async (wallet) => {
  const answer = await fetch(`/api/maker/${wallet}`, { signal: AbortSignal.timeout(10_000) });
  if (answer.status === 404) return null;
  if (!answer.ok) throw new Error(`/api/maker/${wallet} says ${answer.status}`);
  return readMakerResponse(await answer.json());
});

/** The banner a coin was given at pump.fun, if it has one there. */
export const useBanner = about<string | null>(300_000, async (mint) => picture(await ask(`/api/banner/${mint}`)));
export const useAbout = about<string | null>(600_000, async (mint) => {
  const answer = await fetch(`/api/about/${mint}`, { signal: AbortSignal.timeout(10_000) });
  if (answer.status === 404) return null;
  if (!answer.ok) throw new Error(`/api/about/${mint} says ${answer.status}`);
  const raw = record(await answer.json());
  return typeof raw.description === "string" && raw.description.trim() ? raw.description.trim() : null;
});
