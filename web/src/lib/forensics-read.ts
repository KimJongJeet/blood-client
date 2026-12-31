// The shape in which the page hands on who belongs together, the addresses that everybody knows, and the engine's older page
// about the first buyers of a coin. Who belongs together is found out in forensics/judge.ts.

export type HolderRole =
  | "creator"
  | "bundler"
  | "delayed"
  | "hidden"
  | "fresh"
  | "bridge"
  | "cluster"
  | "sync"
  | "hop2"
  | "distributor";
export type ClusterKind = "bundle" | "transfer" | "funder" | "bridge" | "hop2" | "sync";
export type FunderKind = "cex" | "bridge" | "mixer" | "bot" | "wallet";

export interface ForensicsNode {
  address: string;
  pct: number;
  roles: HolderRole[];
  clusterId: number | null;
  funder: string | null;
  funderLabel: string | null;
  funderKind: FunderKind | null;
  fundedAt: number | null;
  slotDelta: number | null;
  buys: number;
  receivedPct: number;
  sells?: number;
  fundedSol?: number | null;
  grandparent?: string | null;
  grandparentLabel?: string | null;
  grandparentKind?: FunderKind | null;
  grandparentSol?: number | null;
  grandparentAt?: number | null;
  firstSlot?: number | null;
  isHub?: boolean;
  hubLabel?: string | null;
}

export interface ForensicsEdge {
  from: string;
  to: string;
  kind: ClusterKind;
  label: string;
  sol?: number | null;
  pct?: number | null;
  slot?: number | null;
  directed?: boolean;
}

export interface ForensicsCluster {
  id: number;
  kind: ClusterKind;
  label: string;
  root: string | null;
  wallets: string[];
  totalPct: number;
  count: number;
  rootLabel?: string | null;
  evidence?: string;
  windowSec?: number | null;
  totalFundedSol?: number | null;
  hopDepth?: 1 | 2;
}

export interface ForensicsBucket {
  count: number;
  pct: number;
  wallets: string[];
}

export interface CreatorFunderSummary {
  address: string;
  label: string | null;
  kind: FunderKind | null;
  fundedSol: number | null;
  fundedAt: number | null;
  grandparent: string | null;
  grandparentLabel: string | null;
  grandparentKind: FunderKind | null;
}

export interface ForensicsReport {
  birthSlot: number | null;
  analyzedHolders: number;
  block0Bundlers: ForensicsBucket;
  delayedBundlers: ForensicsBucket;
  hiddenSplits: ForensicsBucket;
  freshWallets: ForensicsBucket;
  bridgeFunded: ForensicsBucket;
  clusteredPct: number;
  clusters: ForensicsCluster[];
  nodes: ForensicsNode[];
  edges: ForensicsEdge[];
  cabalPct?: number;
  multiHopTrees?: ForensicsBucket;
  syncWaves?: ForensicsBucket;
  creatorFunder?: CreatorFunderSummary | null;
  /** What was bought in bundles, in percent of the supply, and what is left of it: with those who bought it, and with those they sent it to.
   *  `later`: some of it was not bought at the launch. */
  launch?: { groups: number; wallets: number; took: number; held: number; passed: number; later?: boolean } | null;
  /** What was handed on through the pool in groups that are none of those, by how many, to how many, and what these groups have now. */
  spread?: { groups: number; by: number; wallets: number; took: number; held: number; maker: boolean } | null;
  /** Many stakes of one size that nothing else ties. */
  alike?: { groups: number; wallets: number; held: number } | null;
}

export interface KnownFunderInfo {
  label: string;
  kind: "cex" | "bridge" | "mixer" | "bot";
}

export interface NodeForensicsWallet {
  address: string;
  amount: number;
  firstSlot: number | null;
  buys: number;
  sells: number;
  received: number;
  early: boolean;
}

export interface NodeForensicsTransfer {
  from: string;
  to: string;
  amount: number;
  slot: number | null;
}

export interface NodeSafety {
  mintable: boolean;
  freezable: boolean;
  mutable: boolean | null;
  transferFeePct: number | null;
  permanentDelegate: boolean;
  transferHook: boolean;
  defaultFrozen: boolean;
  closeAuthority: boolean;
  lockKind: "curve" | "burned" | null;
  locked: number | null;
  lpMint: string | null;
}

export interface NodeForensics {
  whole: boolean;
  birthSlot: number | null;
  maker: string | null;
  supply: number | null;
  wallets: NodeForensicsWallet[];
  transfers: NodeForensicsTransfer[];
  funders?: Map<string, SolFunderInfo>;
  safety?: NodeSafety | null;
}

export interface SolFunderInfo {
  funder: string | null;
  fundedAt: number | null;
  fundedSol: number;
  funderLabel: string | null;
  funderKind: FunderKind | null;
}

const SYSTEM_PROGRAM = "11111111111111111111111111111111";
const ADDRESS_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

const MAX_SUPPLY = 1e24;
/**
 * Verified public Solana mainnet hot wallets, instant exchangers, cross-chain bridge programs/solvers,
 * shielded privacy pools/programs, and trading-bot fee routers.
 */
export const KNOWN_FUNDERS: ReadonlyMap<string, KnownFunderInfo> = new Map<string, KnownFunderInfo>([
  // Centralized exchanges (CEX hot / reserve wallets)
  ["5tzFkiKscXHK5ZXCGbXZxdw7gTjjD1mBwuoFbhUvuAi9", { label: "Binance", kind: "cex" }],
  ["2ojv9BAiHUrvsm9gxDe7fJSzbNZSJcxZvf8dqmWGHG8S", { label: "Binance", kind: "cex" }],
  ["9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM", { label: "Binance", kind: "cex" }],
  ["3yFwqXBfZY4jBVUafQ1YEXw189y2dN3V5KQq9uzBDy1E", { label: "Binance", kind: "cex" }],
  ["3gd3dqgtJ4jWfBfLYTX67DALFetjc5iS72sCgRhCkW2u", { label: "Binance", kind: "cex" }],
  ["5VCwKtCXgCJ6kit5FybXjvriW3xELsFDhYrPSqtJNmcD", { label: "OKX", kind: "cex" }],
  ["is6MTRHEgyFLNTfYcuV4QBWLjrZBfmhVNYR6ccgr8KV", { label: "OKX", kind: "cex" }],
  ["9un5wqE3q4oCjyrDkwsdD48KteCJitQX5978Vh7KKxHo", { label: "OKX", kind: "cex" }],
  ["AC5RDfQFmDS1deWZos921JfqscXdByf8BKHs5ACWjtW2", { label: "Bybit", kind: "cex" }],
  ["42brAgAVNzMBP7aaktPvAmBSPEkehnFQejiZc53EpJFd", { label: "Bybit", kind: "cex" }],
  ["H8sMJSCQxfKiFTCfDR3DUMLPwcRbM61LGFJ8N4dK3WjS", { label: "Coinbase", kind: "cex" }],
  ["2AQdpHJ2JpcEgPiATUXjQxA8QmafFegfQwSLWSprPicm", { label: "Coinbase", kind: "cex" }],
  ["GJRs4FwHtemZ5ZE9x3FNvJ8TMwitKTh21yxdRPqn7npE", { label: "Coinbase", kind: "cex" }],
  ["D89hHJT5Aqyx1trP6EnGY9jJUB3whgnq3aUvvCqedvzf", { label: "Coinbase", kind: "cex" }],
  ["BmFdpraQhkiDQE6SnfG5omcA1VwzqfXrwtNYBwWTymy6", { label: "KuCoin", kind: "cex" }],
  ["HVh6wHNBAsG3pq1Bj5oCzRjoWKVogEDHwUHkRz3ekFgt", { label: "KuCoin", kind: "cex" }],
  ["u6PJ8DtQuPFnfmwHbGFULQ4u4EgjDiyYKjVEsynXq2w", { label: "Gate.io", kind: "cex" }],
  ["ASTyfSima4LLAdDgoFGkgqoKowG1LZFDr9fAQrg7iaJZ", { label: "MEXC", kind: "cex" }],
  ["5PAhQiYdLBd6SVdjzBQDxUAEFyDdF5ExNPQfcscnPRj5", { label: "MEXC", kind: "cex" }],
  ["FWznbcNXWQuHTawe9RxvQ2LdCENssh12dsznf4RiouN5", { label: "Kraken", kind: "cex" }],
  ["A77HErqtfN1hLLpvZ9pCtu66FEtM8BveoaKbbMoZ4RiR", { label: "Bitget", kind: "cex" }],
  ["88xTWZMeKfiTgbfEmPLdsUCQcZinwUfk25EBQZ21XMAZ", { label: "HTX", kind: "cex" }],
  ["AobVSwdW9BbpMdJvTqeCN4hPAmh4rHm7vwLnQ5ATSyrS", { label: "Crypto.com", kind: "cex" }],
  ["7mhcgF1DVsj5iv4CxZDgp51H6MBBwqamsH1KnqXhSRc5", { label: "Upbit", kind: "cex" }],
  ["DwdrYTtTWHfnfJBiN2RH6EgPbquDQLjZTfTwpykPEq1g", { label: "Robinhood", kind: "cex" }],
  ["FxteHmLwG9nk1eL4pjNve3Eub2goGkkz6g6TbvdmW46a", { label: "Bitfinex", kind: "cex" }],
  ["HBxZShcE86UMmF93KUM8eWJKqeEXi5cqWCLYLMMhqMYm", { label: "Bitstamp", kind: "cex" }],

  // Instant exchangers, cross-chain bridges, and verified SVM bridge solvers/programs
  ["G2YxRa6wt1qePMwfJzdXZG62ej4qaTC7YURzuh2Lwd3t", { label: "ChangeNOW", kind: "bridge" }],
  ["5ndLnEYqSFiA5yUFHo6LVZ1eWc6Rhh11K5CfJNkoHEPs", { label: "FixedFloat", kind: "bridge" }],
  ["99vQwtBwYtrqqD9YSXbdum3KBdxPAVxYTaQ3cfnJSrN2", { label: "Relay Bridge", kind: "bridge" }],
  ["F7p3dFrjRTbtRp8FRF6qHLomXbKRBzpvBLjtQcfcgmNe", { label: "Relay Bridge", kind: "bridge" }],
  ["4KdsvcEJ2JakGhbZtMFyFZdWbt9unisT5LeCm8FmSJY3", { label: "Relay Bridge", kind: "bridge" }],
  ["mayan34VedncxdK2XobtvWFDXQASUTBXhUVzt2kKgny", { label: "Mayan Bridge", kind: "bridge" }],
  ["FC4eXxkyrMPTjiYUpp4EAnkmwMbQyZ6NDCh1kfLn6vsf", { label: "Mayan Bridge", kind: "bridge" }],
  ["dst5MGcFPoBeREFAA5E3tU5ij8m5uVYwkzkSAbsLbNo", { label: "deBridge", kind: "bridge" }],
  ["src5qyZHqTqecJV4aY6Cb6zDZLMDzrDKKezs22MPHr4", { label: "deBridge", kind: "bridge" }],
  ["wormDTUJ6AWPNvk59vGQbDvGJmqbDTdgWgAqcLBCgUb", { label: "Wormhole", kind: "bridge" }],
  ["worm2ZoG2kUd4vFXhvjh93UUH596ayRfgQ2MgjNMTth", { label: "Wormhole", kind: "bridge" }],
  ["Cctp2Kcn6f7Q3iCofzdJosrm5SCoKm1GBM5fTPomm73Z", { label: "Allbridge", kind: "bridge" }],
  ["45BazLaS2aKiN5CKcxp4iSbvFJN8fE5aBSX3vhabVsNA", { label: "Allbridge", kind: "bridge" }],
  ["BrdgN2RPzEMWF96ZbnnJaUtQDQx7VRXYaHHbYCBvceWB", { label: "Allbridge", kind: "bridge" }],
  ["CCTPmbSD7gX1bxKPAmg77w8oFzNFpaQiQUWD43TKaecd", { label: "Circle CCTP", kind: "bridge" }],
  ["CCTPiPYPc6AsJuwueEnWgSgucamXDZwBd53dQ11YiKX3", { label: "Circle CCTP", kind: "bridge" }],
  ["CCTPV2Sm4AdWt5296sk4P66VBZ7bEhcARwFaaS9YPbeC", { label: "Circle CCTP", kind: "bridge" }],
  ["CCTPV2vPZJS2u2BBsUoscuikbYjnpFmbFsvVuJdgUMQe", { label: "Circle CCTP", kind: "bridge" }],
  ["76y77prsiCMvXMjuoZ5VRrhG5qYBrUMYTE5WgHqgjEn6", { label: "LayerZero", kind: "bridge" }],

  // Shielded privacy pools and mixers on Solana
  ["4AV2Qzp3N4c9RfzyEbNZs2wqWfW4EwKnnxFAZCndvfGh", { label: "Privacy Cash", kind: "mixer" }],
  ["9fhQBbumKEFuXtMBDw8AaQyAjCorLGJQiS3skWZdQyQD", { label: "Privacy Cash", kind: "mixer" }],
  ["4CgyHKuP6yi1vbmcdsArngEKcETR4nZupqYEMk2hEoQd", { label: "Elusiv", kind: "mixer" }],

  // Trading-bot fee wallets and execution routers on Solana
  ["9yMwSPk9mrXSN7yDHUuZurAh1sjbJsfpUqjZ7SvVtdco", { label: "Trojan", kind: "bot" }],
  ["AVUCZyuT35YSuj4RH7fwiyPu82Djn2Hfg7y2ND2XcnZH", { label: "Photon", kind: "bot" }],
  ["9RYJ3qr5eU5xAooqVcbmdeusjcViL5Nkiq7Gske3tiKq", { label: "BullX", kind: "bot" }],
  ["MaestroUL88UBnZr3wfoN7hqmNWFi3ZYCGqZoJJHE36", { label: "Maestro", kind: "bot" }],
  ["BB5dnY55FXS1e1NXqZDwCzgdYJdMCj3B92PU6Q5Fb6DT", { label: "GMGN", kind: "bot" }],
  ["7HeD6sLLqAnKVRuSfc1Ko3BSPMNKWgGTiWLKXJF31vKM", { label: "Bloom", kind: "bot" }],
  ["b1oomGGqPKGD6errbyfbVMBuzSC8WtAAYo8MwNafWW1", { label: "Bloom", kind: "bot" }],
  ["7LCZckF6XXGQ1hDY6HFXBKWAtiUgL9QY5vj1C4Bn1Qjj", { label: "Axiom", kind: "bot" }],
  ["FLASHX8DrLbgeR8FcfNV1F5krxYcYMUdBkrP1EPBtxB9", { label: "Axiom", kind: "bot" }],
  ["VAULTkV5rgY9WqZtvaMHvctrKMwQw8bCfSJF4nga2D4", { label: "Axiom", kind: "bot" }],
  ["47hEzz83VFR23rLTEeVm9A7eFzjJwjvdupPPmX3cePqF", { label: "Banana Gun", kind: "bot" }],
  ["4BBNEVRgrxVKv9f7pMNE788XM1tt379X9vNjpDH2KCL7", { label: "Banana Gun", kind: "bot" }],
]);

type Raw = Record<string, unknown>;

function record(value: unknown): Raw {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Raw) : {};
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function isAddress(value: unknown): value is string {
  return typeof value === "string" && ADDRESS_RE.test(value);
}

function finiteNonNeg(value: unknown, max = MAX_SUPPLY): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= max ? value : null;
}

function positiveInt(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
  const rounded = Math.floor(value);
  return rounded > 0 ? rounded : null;
}

function nonNegInt(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return 0;
  return Math.floor(value);
}

/**
 * Parses Blood node `/market/forensics/<mint>` JSON (`whole`, `birthSlot`, `maker`, `supply`,
 * `wallets`, `transfers`). Supports the node's compact tuple encoding as well as object rows.
 */
export function parseNodeForensics(answer: unknown): NodeForensics | null {
  const page = record(answer);
  if (!Array.isArray(page.wallets)) return null;

  const whole = page.whole === 1 || page.whole === true;
  const birthSlot = positiveInt(page.birthSlot);
  const maker = isAddress(page.maker) && page.maker !== SYSTEM_PROGRAM ? page.maker : null;
  const rawSupply = finiteNonNeg(page.supply, MAX_SUPPLY);
  const supply = rawSupply !== null && rawSupply > 0 ? rawSupply : null;

  const walletMap = new Map<string, NodeForensicsWallet>();
  for (const entry of page.wallets) {
    let address: unknown;
    let amount: number;
    let firstSlot: number | null;
    let buys: number;
    let sells: number;
    let received: number;
    let early: boolean;

    if (Array.isArray(entry)) {
      address = entry[0];
      amount = finiteNonNeg(entry[1]) ?? 0;
      firstSlot = positiveInt(entry[2]);
      buys = nonNegInt(entry[3]);
      sells = nonNegInt(entry[4]);
      received = finiteNonNeg(entry[5]) ?? 0;
      early = entry[6] === 1 || entry[6] === true;
    } else {
      const obj = record(entry);
      address = obj.address;
      amount = finiteNonNeg(obj.amount) ?? 0;
      firstSlot = positiveInt(obj.firstSlot);
      buys = nonNegInt(obj.buys);
      sells = nonNegInt(obj.sells);
      received = finiteNonNeg(obj.received) ?? 0;
      early = obj.early === 1 || obj.early === true;
    }

    if (!isAddress(address)) continue;
    const prev = walletMap.get(address);
    if (!prev) {
      walletMap.set(address, { address, amount, firstSlot, buys, sells, received, early });
    } else {
      prev.amount = Math.max(prev.amount, amount);
      if (firstSlot !== null && (prev.firstSlot === null || firstSlot < prev.firstSlot)) prev.firstSlot = firstSlot;
      prev.buys = Math.max(prev.buys, buys);
      prev.sells = Math.max(prev.sells, sells);
      prev.received = Math.max(prev.received, received);
      prev.early = prev.early || early;
    }
  }

  const transfers: NodeForensicsTransfer[] = [];
  for (const entry of list(page.transfers)) {
    let from: unknown;
    let to: unknown;
    let amount: number;
    let slot: number | null;

    if (Array.isArray(entry)) {
      from = entry[0];
      to = entry[1];
      amount = finiteNonNeg(entry[2]) ?? 0;
      slot = positiveInt(entry[3]);
    } else {
      const obj = record(entry);
      from = obj.from;
      to = obj.to;
      amount = finiteNonNeg(obj.amount) ?? 0;
      slot = positiveInt(obj.slot);
    }

    if (!isAddress(from) || !isAddress(to) || from === to) continue;
    transfers.push({ from, to, amount, slot });
  }

  const funders = new Map<string, SolFunderInfo>();
  for (const entry of list(page.funders)) {
    let wallet: unknown;
    let funder: unknown;
    let fundedSol: number;
    let fundedAt: number | null;

    if (Array.isArray(entry)) {
      wallet = entry[0];
      funder = entry[1];
      fundedSol = finiteNonNeg(entry[2], 1e9) ?? 0;
      fundedAt = positiveInt(entry[3]);
    } else {
      const obj = record(entry);
      wallet = obj.wallet;
      funder = obj.funder;
      fundedSol = finiteNonNeg(obj.sol ?? obj.fundedSol, 1e9) ?? 0;
      fundedAt = positiveInt(obj.at ?? obj.fundedAt);
    }

    if (!isAddress(wallet) || !isAddress(funder) || wallet === funder || funder === SYSTEM_PROGRAM) continue;
    if (funders.has(wallet)) continue;
    const known = KNOWN_FUNDERS.get(funder);
    funders.set(wallet, {
      funder,
      fundedAt,
      fundedSol,
      funderLabel: known?.label ?? null,
      funderKind: known?.kind ?? "wallet",
    });
  }

  let safety: NodeSafety | null = null;
  if (page.safety && typeof page.safety === "object" && !Array.isArray(page.safety)) {
    const rawSafety = record(page.safety);
    if (typeof rawSafety.mintable === "boolean" && typeof rawSafety.freezable === "boolean") {
      const rawLockKind = rawSafety.lockKind;
      const lockKind: "curve" | "burned" | null =
        rawLockKind === "curve" || rawLockKind === "burned" ? rawLockKind : null;
      const rawLocked = finiteNonNeg(rawSafety.locked, 100);
      safety = {
        mintable: rawSafety.mintable,
        freezable: rawSafety.freezable,
        mutable: typeof rawSafety.mutable === "boolean" ? rawSafety.mutable : null,
        transferFeePct: finiteNonNeg(rawSafety.transferFeePct, 100),
        permanentDelegate: rawSafety.permanentDelegate === true,
        transferHook: rawSafety.transferHook === true,
        defaultFrozen: rawSafety.defaultFrozen === true,
        closeAuthority: rawSafety.closeAuthority === true,
        lockKind,
        locked: lockKind !== null ? (rawLocked ?? 100) : null,
        lpMint: isAddress(rawSafety.lpMint) ? rawSafety.lpMint : null,
      };
    }
  }

  return {
    whole,
    birthSlot,
    maker,
    supply,
    wallets: [...walletMap.values()],
    transfers,
    ...(funders.size > 0 ? { funders } : {}),
    ...(safety ? { safety } : {}),
  };
}
