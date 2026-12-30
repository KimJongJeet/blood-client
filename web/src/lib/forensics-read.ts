// Pure on-chain funding graph, bundler, hidden-split, and bridge/mixer forensics engine.
// Runs directly in Node tests and server routes without `server-only` or `@solana/web3.js`.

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
  /** What was bought together at the launch, in percent of the supply, and what is left of it: with those who bought it, and with those they sent it to. */
  launch?: { groups: number; wallets: number; took: number; held: number; passed: number } | null;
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

export interface BirthBundlersResult {
  birthSlot: number | null;
  madeAt: number | null;
  byWallet: Map<string, number>;
}

export interface ForensicsHolderInput {
  address: string;
  pct: number;
  firstSlot?: number | null;
  buys?: number | null;
  sells?: number | null;
  receivedPct?: number | null;
  receivedAmount?: number | null;
  early?: boolean;
}

export interface ForensicsTransferInput {
  from: string;
  to: string;
  amount?: number;
  pct?: number;
  slot?: number | null;
}

export interface ForensicsInput {
  creator: string | null;
  birthSlot: number | null;
  madeAt: number | null;
  supply?: number | null;
  hasWholeBuysData?: boolean;
  holders: ForensicsHolderInput[];
  transfers?: ForensicsTransferInput[];
  funders?: ReadonlyMap<string, SolFunderInfo> | Record<string, SolFunderInfo>;
  grandparents?: ReadonlyMap<string, SolFunderInfo> | Record<string, SolFunderInfo>;
  creatorFunder?: SolFunderInfo | null;
  earlySlots?: ReadonlyMap<string, number>;
  excludeOwners?: ReadonlySet<string>;
  nowSec?: number;
}

const SYSTEM_PROGRAM = "11111111111111111111111111111111";
const INCINERATOR_ADDRESS = "1nc1nerator11111111111111111111111111111111";
const DEAD_PREFIX = /^dead/i;
const ADDRESS_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

const MAX_NODES = 48;
const MAX_HUB_NODES = 10;
const MAX_TOTAL_NODES = 58;
const MAX_CLUSTERS = 16;
const MAX_EDGES = 140;
const MAX_SUPPLY = 1e24;
const LAMPORTS_PER_SOL = 1_000_000_000;

const FRESH_LOOKBACK_SEC = 86_400;
const FRESH_AFTER_LAUNCH_SEC = 300;
const CEX_BURST_WINDOW_SEC = 900;
const DELAYED_MAX_SLOTS = 8;
const HIDDEN_MIN_PCT = 0.05;
const SYNC_WAVE_MIN_WALLETS = 3;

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

function isBurnLike(address: string): boolean {
  return (
    address === SYSTEM_PROGRAM ||
    address === INCINERATOR_ADDRESS ||
    (address.length >= 32 && DEAD_PREFIX.test(address))
  );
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

function roundPct(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.round(Math.min(100, value) * 100) / 100;
}

function formatPct(value: number): string {
  const clean = roundPct(value);
  if (clean < 0.1) return clean.toFixed(2);
  const one = Math.round(clean * 10) / 10;
  return Number.isInteger(one) ? String(one) : one.toFixed(1);
}

function toUnixSeconds(value: number | null | undefined): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
  return value > 1e12 ? Math.floor(value / 1000) : Math.floor(value);
}

function parseLamports(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return value;
  if (typeof value === "string" && /^\d+$/.test(value)) {
    const parsed = Number(value);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return 0;
}

function parseBigIntAmount(value: unknown): bigint {
  if (typeof value === "string" && /^\d+$/.test(value)) {
    try {
      return BigInt(value);
    } catch {
      return 0n;
    }
  }
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) {
    return BigInt(value);
  }
  return 0n;
}

function extractAccountKeys(tx: Raw): { keys: string[]; signers: Set<string> } {
  const message = record(record(tx.transaction).message);
  const meta = record(tx.meta);
  const keys: string[] = [];
  const signers = new Set<string>();

  for (const entry of list(message.accountKeys)) {
    if (typeof entry === "string") {
      keys.push(entry);
    } else {
      const obj = record(entry);
      const pubkey = typeof obj.pubkey === "string" ? obj.pubkey : "";
      keys.push(pubkey);
      if (obj.signer === true && isAddress(pubkey)) signers.add(pubkey);
    }
  }

  const loaded = record(meta.loadedAddresses);
  for (const addr of list(loaded.writable)) {
    if (typeof addr === "string") keys.push(addr);
  }
  for (const addr of list(loaded.readonly)) {
    if (typeof addr === "string") keys.push(addr);
  }

  if (signers.size === 0 && keys.length > 0 && isAddress(keys[0])) {
    signers.add(keys[0]);
  }

  return { keys, signers };
}

function allInstructions(tx: Raw): Raw[] {
  const message = record(record(tx.transaction).message);
  const meta = record(tx.meta);
  const top = list(message.instructions).map(record);
  const inner = list(meta.innerInstructions).flatMap((group) => list(record(group).instructions).map(record));
  return [...top, ...inner];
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

/**
 * Inspects a single `jsonParsed` Solana transaction (`getTransactionsForAddress`) for a target wallet
 * to identify its primary incoming SOL funder, funding timestamp, SOL amount, and known CEX/bridge/mixer label.
 */
export function extractSolFunder(tx: unknown, wallet: string): SolFunderInfo {
  const empty: SolFunderInfo = {
    funder: null,
    fundedAt: null,
    fundedSol: 0,
    funderLabel: null,
    funderKind: null,
  };
  if (!isAddress(wallet)) return empty;

  const raw = record(tx);
  const meta = record(raw.meta);
  if (meta.err !== null && meta.err !== undefined) return empty;

  const fundedAt = positiveInt(raw.blockTime);
  const { keys } = extractAccountKeys(raw);
  const instructions = allInstructions(raw);

  // Accumulate incoming SystemProgram SOL transfers/account creations to `wallet` across top + inner instructions.
  const incomingBySource = new Map<string, number>();
  for (const ix of instructions) {
    const isSystem = ix.program === "system" || ix.programId === SYSTEM_PROGRAM;
    if (!isSystem) continue;

    const parsed = record(ix.parsed);
    const type = typeof parsed.type === "string" ? parsed.type : "";
    if (
      type !== "transfer" &&
      type !== "createAccount" &&
      type !== "transferWithSeed" &&
      type !== "createAccountWithSeed"
    ) {
      continue;
    }

    const info = record(parsed.info);
    const dest = type === "createAccount" || type === "createAccountWithSeed" ? info.newAccount : info.destination;
    const source = info.source;
    const lamports = parseLamports(info.lamports);
    if (dest !== wallet || !isAddress(source) || source === wallet || lamports <= 0) continue;

    incomingBySource.set(source, (incomingBySource.get(source) ?? 0) + lamports);
  }

  let funder: string | null = null;
  let fundedLamports = 0;

  if (incomingBySource.size > 0) {
    for (const [source, lamports] of incomingBySource) {
      if (
        lamports > fundedLamports ||
        (lamports === fundedLamports && KNOWN_FUNDERS.has(source) && (!funder || !KNOWN_FUNDERS.has(funder)))
      ) {
        funder = source;
        fundedLamports = lamports;
      }
    }
  } else {
    // Fallback: if wallet balance increased and fee payer differs from wallet, attribute funding to fee payer.
    const preBalances = list(meta.preBalances);
    const postBalances = list(meta.postBalances);
    const walletIdx = keys.indexOf(wallet);
    const feePayer = keys[0];
    if (walletIdx >= 0 && isAddress(feePayer) && feePayer !== wallet) {
      const pre = typeof preBalances[walletIdx] === "number" ? preBalances[walletIdx] : null;
      const post = typeof postBalances[walletIdx] === "number" ? postBalances[walletIdx] : null;
      if (pre !== null && post !== null && post > pre) {
        funder = feePayer;
        fundedLamports = post - pre;
      }
    }
  }

  if (!funder) return empty;

  const directKnown = KNOWN_FUNDERS.get(funder);
  let funderLabel: string | null = directKnown?.label ?? null;
  let funderKind: FunderKind = directKnown?.kind ?? "wallet";

  // Even when a bridge/mixer routes SOL through an ephemeral solver/relayer EOA, detect the protocol
  // from the invoked program IDs and participating accounts in the same funding transaction.
  if (!directKnown) {
    let txProtocol: KnownFunderInfo | null = null;
    const checkProtocol = (addr: unknown) => {
      if (!isAddress(addr)) return;
      const info = KNOWN_FUNDERS.get(addr);
      if (!info || info.kind === "cex" || info.kind === "bot") return;
      if (!txProtocol || (txProtocol.kind === "bridge" && info.kind === "mixer")) {
        txProtocol = info;
      }
    };
    for (const ix of instructions) checkProtocol(ix.programId);
    for (const key of keys) checkProtocol(key);
    if (txProtocol !== null) {
      const matched: KnownFunderInfo = txProtocol;
      funderLabel = matched.label;
      funderKind = matched.kind;
    }
  }

  return {
    funder,
    fundedAt,
    fundedSol: Math.round((fundedLamports / LAMPORTS_PER_SOL) * 1e6) / 1e6,
    funderLabel,
    funderKind,
  };
}

/**
 * Extracts exact token `birthSlot`, `madeAt` (Unix seconds), and earliest participating slot per buyer/receiver
 * from chronologically ordered `getTransactionsForAddress(mint)` entries.
 */
export function extractBirthBundlersFromTxs(txs: unknown[], mint: string): BirthBundlersResult {
  const byWallet = new Map<string, number>();
  if (!isAddress(mint) || !Array.isArray(txs) || txs.length === 0) {
    return { birthSlot: null, madeAt: null, byWallet };
  }

  const valid: { slot: number; blockTime: number | null; raw: Raw }[] = [];
  for (const item of txs) {
    const raw = record(item);
    const meta = record(raw.meta);
    if (meta.err !== null && meta.err !== undefined) continue;
    const slot = positiveInt(raw.slot);
    if (slot === null) continue;
    valid.push({ slot, blockTime: positiveInt(raw.blockTime), raw });
  }

  if (valid.length === 0) return { birthSlot: null, madeAt: null, byWallet };
  valid.sort((a, b) => a.slot - b.slot);

  const birthSlot = valid[0].slot;
  let madeAt: number | null = null;
  for (const item of valid) {
    if (item.blockTime !== null) {
      madeAt = item.blockTime;
      break;
    }
  }

  const recordSlot = (wallet: string, slot: number) => {
    if (!isAddress(wallet) || isBurnLike(wallet)) return;
    const prev = byWallet.get(wallet);
    if (prev === undefined || slot < prev) byWallet.set(wallet, slot);
  };

  for (const item of valid) {
    const meta = record(item.raw.meta);
    const { keys, signers } = extractAccountKeys(item.raw);

    const preByOwner = new Map<string, bigint>();
    const postByOwner = new Map<string, bigint>();

    for (const bal of list(meta.preTokenBalances)) {
      const b = record(bal);
      if (b.mint !== mint || !isAddress(b.owner)) continue;
      const amt = parseBigIntAmount(record(b.uiTokenAmount).amount);
      preByOwner.set(b.owner, (preByOwner.get(b.owner) ?? 0n) + amt);
    }

    for (const bal of list(meta.postTokenBalances)) {
      const b = record(bal);
      if (b.mint !== mint || !isAddress(b.owner)) continue;
      const amt = parseBigIntAmount(record(b.uiTokenAmount).amount);
      postByOwner.set(b.owner, (postByOwner.get(b.owner) ?? 0n) + amt);
    }

    let sawReceiver = false;
    for (const [owner, postAmt] of postByOwner) {
      const preAmt = preByOwner.get(owner) ?? 0n;
      if (postAmt > preAmt) {
        recordSlot(owner, item.slot);
        sawReceiver = true;
      }
    }

    // Also record fee payer / signers in the early launch window (catches same-tx buy+transfer or minimal fixtures).
    if (item.slot - birthSlot <= DELAYED_MAX_SLOTS) {
      const feePayer = keys[0];
      if (isAddress(feePayer)) recordSlot(feePayer, item.slot);
      if (!sawReceiver) {
        for (const signer of signers) recordSlot(signer, item.slot);
      }
    }
  }

  return { birthSlot, madeAt, byWallet };
}

class UnionFind {
  private readonly parent: number[];
  private readonly rank: number[];

  constructor(size: number) {
    this.parent = Array.from({ length: size }, (_, i) => i);
    this.rank = new Array<number>(size).fill(0);
  }

  find(x: number): number {
    let root = x;
    while (this.parent[root] !== root) root = this.parent[root];
    let cur = x;
    while (this.parent[cur] !== root) {
      const next = this.parent[cur];
      this.parent[cur] = root;
      cur = next;
    }
    return root;
  }

  union(a: number, b: number): void {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra === rb) return;
    if (this.rank[ra] < this.rank[rb]) {
      this.parent[ra] = rb;
    } else if (this.rank[ra] > this.rank[rb]) {
      this.parent[rb] = ra;
    } else {
      this.parent[rb] = ra;
      this.rank[ra]++;
    }
  }
}

interface WorkingHolder {
  address: string;
  pct: number;
  firstSlot: number | null;
  slotDelta: number | null;
  buys: number;
  sells: number;
  receivedPct: number;
  funder: string | null;
  funderLabel: string | null;
  funderKind: FunderKind | null;
  fundedAt: number | null;
  fundedSol: number | null;
  grandparent: string | null;
  grandparentLabel: string | null;
  grandparentKind: FunderKind | null;
  grandparentSol: number | null;
  grandparentAt: number | null;
  isHub: boolean;
  hubLabel: string | null;
  hubRoles: HolderRole[];
}

const CLUSTER_KIND_PRIORITY: Record<ClusterKind, number> = {
  transfer: 6,
  bundle: 5,
  hop2: 4,
  funder: 3,
  bridge: 2,
  sync: 1,
};

const CABAL_ROLES: ReadonlySet<HolderRole> = new Set<HolderRole>([
  "creator",
  "bundler",
  "delayed",
  "hidden",
  "sync",
  "hop2",
  "cluster",
]);

function roundSol(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

function positiveSol(value: unknown): number | null {
  const num = finiteNonNeg(value, 1e9);
  return num !== null && num > 0 ? roundSol(num) : null;
}

function formatSolShort(sol: number): string {
  if (sol >= 10) return `${Math.round(sol * 10) / 10} SOL`;
  if (sol >= 0.1) return `${Math.round(sol * 100) / 100} SOL`;
  return `${Math.round(sol * 1000) / 1000} SOL`;
}

function formatWindowShort(sec: number): string {
  const clean = Math.max(0, Math.round(sec));
  if (clean < 120) return `${clean}s`;
  if (clean < 3600) return `${Math.round(clean / 60)}m`;
  const hours = Math.round((clean / 3600) * 10) / 10;
  return `${hours}h`;
}

function getFunderInfo(
  funders: ForensicsInput["funders"],
  address: string,
): SolFunderInfo | null {
  if (!funders) return null;
  if (funders instanceof Map) return funders.get(address) ?? null;
  const rec = funders as Record<string, SolFunderInfo | undefined>;
  return Object.prototype.hasOwnProperty.call(rec, address) ? (rec[address] ?? null) : null;
}

function makeBucket(nodes: readonly ForensicsNode[], role: HolderRole): ForensicsBucket {
  const wallets: string[] = [];
  let pctSum = 0;
  for (const node of nodes) {
    if (node.isHub || !node.roles.includes(role)) continue;
    wallets.push(node.address);
    pctSum += node.pct;
  }
  return {
    count: wallets.length,
    pct: roundPct(pctSum),
    wallets,
  };
}

function emptyBucket(): ForensicsBucket {
  return { count: 0, pct: 0, wallets: [] };
}

/**
 * Runs Union-Find clustering and multi-hop detective forensics over up to 48 top non-market holders
 * (plus up to 10 injected 0%-share puppeteer hub nodes) using 6 on-chain link signals:
 * direct SPL transfers / distributor hubs, shared private SOL funders / mother-wallet hubs,
 * Block-0 launch bundles, coordinated 15-minute CEX/bridge/mixer fresh-wallet bursts,
 * 2-hop grandparent ancestry & creator-ancestor collusion, and synchronized same-slot buy waves.
 */
export function analyzeForensics(input: ForensicsInput): ForensicsReport {
  const creator = isAddress(input.creator) && !isBurnLike(input.creator) ? input.creator : null;
  const birthSlot = positiveInt(input.birthSlot);
  const madeAtSec = toUnixSeconds(input.madeAt);
  const refTime = madeAtSec ?? toUnixSeconds(input.nowSec) ?? Math.floor(Date.now() / 1000);
  const supply = finiteNonNeg(input.supply, MAX_SUPPLY);
  const hasWholeBuysData = input.hasWholeBuysData === true;
  const excluded = input.excludeOwners;

  // Resolve creator's own funder + grandparent summary.
  const rawCreatorFunder =
    input.creatorFunder ?? (creator ? getFunderInfo(input.funders, creator) : null);
  let creatorFunderSummary: CreatorFunderSummary | null = null;
  let creatorGrandparentAt: number | null = null;
  if (rawCreatorFunder && isAddress(rawCreatorFunder.funder)) {
    const cfAddr = rawCreatorFunder.funder;
    const cfKnown = KNOWN_FUNDERS.get(cfAddr);
    const cfLabel = rawCreatorFunder.funderLabel ?? cfKnown?.label ?? null;
    const cfKind: FunderKind = rawCreatorFunder.funderKind ?? cfKnown?.kind ?? "wallet";
    const cfSol = positiveSol(rawCreatorFunder.fundedSol);
    const cfAt = toUnixSeconds(rawCreatorFunder.fundedAt);

    let cgpAddr: string | null = null;
    let cgpLabel: string | null = null;
    let cgpKind: FunderKind | null = null;
    if (cfKind === "wallet") {
      const cgpInfo = getFunderInfo(input.grandparents, cfAddr);
      if (cgpInfo && isAddress(cgpInfo.funder) && cgpInfo.funder !== creator && cgpInfo.funder !== cfAddr) {
        const cgpKnown = KNOWN_FUNDERS.get(cgpInfo.funder);
        cgpAddr = cgpInfo.funder;
        cgpLabel = cgpInfo.funderLabel ?? cgpKnown?.label ?? null;
        cgpKind = cgpInfo.funderKind ?? cgpKnown?.kind ?? "wallet";
        creatorGrandparentAt = toUnixSeconds(cgpInfo.fundedAt);
      }
    }

    creatorFunderSummary = {
      address: cfAddr,
      label: cfLabel,
      kind: cfKind,
      fundedSol: cfSol,
      fundedAt: cfAt,
      grandparent: cgpAddr,
      grandparentLabel: cgpLabel,
      grandparentKind: cgpKind,
    };
  }

  // Dedupe & sanitize non-market holders.
  const merged = new Map<string, WorkingHolder>();
  for (const raw of input.holders ?? []) {
    if (!isAddress(raw.address)) continue;
    if (isBurnLike(raw.address) || excluded?.has(raw.address)) continue;
    const pct = roundPct(typeof raw.pct === "number" ? raw.pct : 0);
    const directSlot = positiveInt(raw.firstSlot);
    const earlySlot = positiveInt(input.earlySlots?.get(raw.address));
    const firstSlot =
      directSlot !== null && earlySlot !== null
        ? Math.min(directSlot, earlySlot)
        : (directSlot ?? earlySlot);
    const buys = nonNegInt(raw.buys);
    const sells = nonNegInt(raw.sells);

    let receivedPct = finiteNonNeg(raw.receivedPct, 1000) ?? 0;
    const recAmt = finiteNonNeg(raw.receivedAmount, MAX_SUPPLY);
    if (recAmt !== null && recAmt > 0 && supply !== null && supply > 0) {
      receivedPct = Math.max(receivedPct, (recAmt / supply) * 100);
    }

    const prev = merged.get(raw.address);
    if (!prev) {
      merged.set(raw.address, {
        address: raw.address,
        pct,
        firstSlot,
        slotDelta: null,
        buys,
        sells,
        receivedPct: roundPct(receivedPct),
        funder: null,
        funderLabel: null,
        funderKind: null,
        fundedAt: null,
        fundedSol: null,
        grandparent: null,
        grandparentLabel: null,
        grandparentKind: null,
        grandparentSol: null,
        grandparentAt: null,
        isHub: false,
        hubLabel: null,
        hubRoles: [],
      });
    } else {
      prev.pct = roundPct(prev.pct + pct);
      if (firstSlot !== null && (prev.firstSlot === null || firstSlot < prev.firstSlot)) {
        prev.firstSlot = firstSlot;
      }
      prev.buys = Math.max(prev.buys, buys);
      prev.sells = Math.max(prev.sells, sells);
      prev.receivedPct = roundPct(Math.max(prev.receivedPct, receivedPct));
    }
  }

  // Augment receivedPct from direct transfer records.
  const transfers = (input.transfers ?? []).filter(
    (tr) => isAddress(tr.from) && isAddress(tr.to) && tr.from !== tr.to,
  );
  const incomingTransferPct = new Map<string, number>();
  for (const tr of transfers) {
    let pct = finiteNonNeg(tr.pct, 1000) ?? 0;
    const amt = finiteNonNeg(tr.amount, MAX_SUPPLY);
    if (pct === 0 && amt !== null && amt > 0 && supply !== null && supply > 0) {
      pct = (amt / supply) * 100;
    }
    if (pct > 0) {
      incomingTransferPct.set(tr.to, (incomingTransferPct.get(tr.to) ?? 0) + pct);
    }
  }
  for (const [addr, holder] of merged) {
    const trPct = incomingTransferPct.get(addr);
    if (trPct !== undefined && trPct > holder.receivedPct) {
      holder.receivedPct = roundPct(trPct);
    }
  }

  // Select top 48 non-market holders sorted by share descending.
  const selected = [...merged.values()]
    .sort((a, b) => b.pct - a.pct || (a.address < b.address ? -1 : a.address > b.address ? 1 : 0))
    .slice(0, MAX_NODES);

  if (selected.length === 0) {
    return {
      birthSlot,
      analyzedHolders: 0,
      block0Bundlers: emptyBucket(),
      delayedBundlers: emptyBucket(),
      hiddenSplits: emptyBucket(),
      freshWallets: emptyBucket(),
      bridgeFunded: emptyBucket(),
      clusteredPct: 0,
      clusters: [],
      nodes: [],
      edges: [],
      cabalPct: 0,
      multiHopTrees: emptyBucket(),
      syncWaves: emptyBucket(),
      creatorFunder: creatorFunderSummary,
    };
  }

  // Attach funder, grandparent, and slotDelta metadata to a holder or creator node.
  const populateHolderMeta = (holder: WorkingHolder) => {
    const fInfo =
      getFunderInfo(input.funders, holder.address) ??
      (creator && holder.address === creator ? (input.creatorFunder ?? null) : null);

    if (fInfo && isAddress(fInfo.funder)) {
      holder.funder = fInfo.funder;
      holder.fundedAt = toUnixSeconds(fInfo.fundedAt);
      holder.fundedSol = positiveSol(fInfo.fundedSol);
      const known = KNOWN_FUNDERS.get(fInfo.funder);
      holder.funderLabel = fInfo.funderLabel ?? known?.label ?? null;
      holder.funderKind = fInfo.funderKind ?? known?.kind ?? "wallet";
    } else if (fInfo) {
      holder.fundedAt = toUnixSeconds(fInfo.fundedAt);
      holder.fundedSol = positiveSol(fInfo.fundedSol);
      holder.funderLabel = fInfo.funderLabel ?? null;
      holder.funderKind = fInfo.funderKind ?? null;
    }

    // Attach 2-hop grandparent metadata only when parent funder is a private wallet.
    if (holder.funder && holder.funderKind === "wallet") {
      const gpInfo = getFunderInfo(input.grandparents, holder.funder);
      if (
        gpInfo &&
        isAddress(gpInfo.funder) &&
        gpInfo.funder !== holder.address &&
        gpInfo.funder !== holder.funder
      ) {
        const gpKnown = KNOWN_FUNDERS.get(gpInfo.funder);
        holder.grandparent = gpInfo.funder;
        holder.grandparentLabel = gpInfo.funderLabel ?? gpKnown?.label ?? null;
        holder.grandparentKind = gpInfo.funderKind ?? gpKnown?.kind ?? "wallet";
        holder.grandparentSol = positiveSol(gpInfo.fundedSol);
        holder.grandparentAt = toUnixSeconds(gpInfo.fundedAt);
      }
    }

    if (birthSlot !== null && holder.firstSlot !== null) {
      holder.slotDelta = holder.firstSlot >= birthSlot ? holder.firstSlot - birthSlot : 0;
    } else {
      holder.slotDelta = null;
    }
  };
  for (const holder of selected) populateHolderMeta(holder);

  const selectedByAddr = new Map<string, WorkingHolder>(selected.map((h) => [h.address, h]));
  const canBeHub = (addr: string | null | undefined): addr is string =>
    isAddress(addr) && !isBurnLike(addr) && !excluded?.has(addr) && !selectedByAddr.has(addr);

  // Pre-aggregate transfers targeting selected holders to identify Distributor Hubs and Creator transfers.
  const transfersToSelectedBySender = new Map<string, Map<string, { pct: number; slot: number | null }>>();
  for (const tr of transfers) {
    if (!selectedByAddr.has(tr.to)) continue;
    let pct = finiteNonNeg(tr.pct, 1000) ?? 0;
    const amt = finiteNonNeg(tr.amount, MAX_SUPPLY);
    if (pct === 0 && amt !== null && amt > 0 && supply !== null && supply > 0) {
      pct = (amt / supply) * 100;
    }
    const slot = positiveInt(tr.slot);
    let byRecipient = transfersToSelectedBySender.get(tr.from);
    if (!byRecipient) {
      byRecipient = new Map();
      transfersToSelectedBySender.set(tr.from, byRecipient);
    }
    const prev = byRecipient.get(tr.to);
    if (!prev) {
      byRecipient.set(tr.to, { pct, slot });
    } else {
      prev.pct += pct;
      if (slot !== null && (prev.slot === null || slot < prev.slot)) prev.slot = slot;
    }
  }

  // Pre-group private funders across selected holders.
  const byPrivateFunder = new Map<string, WorkingHolder[]>();
  for (const holder of selected) {
    if (!holder.funder || holder.funderKind !== "wallet") continue;
    const group = byPrivateFunder.get(holder.funder);
    if (group) group.push(holder);
    else byPrivateFunder.set(holder.funder, [holder]);
  }

  // Pre-compute coordinated 15-minute CEX / Bridge / Mixer fresh-wallet bursts.
  interface EntityBurst {
    entityLabel: string;
    entityKind: FunderKind;
    anchorFunder: string | null;
    members: WorkingHolder[];
  }
  const entityBursts: EntityBurst[] = [];
  const coordinatedBridgeWallets = new Set<string>();
  const byEntity = new Map<string, { label: string; kind: FunderKind; holders: WorkingHolder[] }>();
  for (const holder of selected) {
    if (holder.funderKind !== "cex" && holder.funderKind !== "bridge" && holder.funderKind !== "mixer") continue;
    if (holder.fundedAt === null) continue;
    if (refTime !== null && Math.abs(holder.fundedAt - refTime) > FRESH_LOOKBACK_SEC) continue;

    const entityLabel = holder.funderLabel ?? holder.funder ?? "Exchange";
    const entityKey = `${holder.funderKind}:${entityLabel}`;
    const existing = byEntity.get(entityKey);
    if (existing) existing.holders.push(holder);
    else byEntity.set(entityKey, { label: entityLabel, kind: holder.funderKind, holders: [holder] });
  }
  for (const { label: entityLabel, kind: entityKind, holders: group } of byEntity.values()) {
    if (group.length < 2) continue;
    const byTime = [...group].sort(
      (a, b) => (a.fundedAt ?? 0) - (b.fundedAt ?? 0) || b.pct - a.pct || (a.address < b.address ? -1 : 1),
    );
    let start = 0;
    while (start < byTime.length) {
      const startTime = byTime[start].fundedAt ?? 0;
      let end = start + 1;
      while (end < byTime.length && (byTime[end].fundedAt ?? 0) - startTime <= CEX_BURST_WINDOW_SEC) {
        end++;
      }
      if (end - start >= 2) {
        const burst = byTime.slice(start, end).sort((a, b) => b.pct - a.pct || (a.address < b.address ? -1 : 1));
        for (const member of burst) coordinatedBridgeWallets.add(member.address);
        entityBursts.push({
          entityLabel,
          entityKind,
          anchorFunder: burst[0].funder,
          members: burst,
        });
        start = end;
      } else {
        start++;
      }
    }
  }

  // Pre-compute eligible 2-hop grandparent trees (2+ holders with different private parent funders).
  interface Hop2Group {
    grandparent: string;
    grandparentLabel: string | null;
    grandparentKind: FunderKind;
    members: WorkingHolder[];
  }
  const byGrandparent = new Map<string, Hop2Group>();
  for (const holder of selected) {
    if (!holder.funder || holder.funderKind !== "wallet" || !holder.grandparent || !holder.grandparentKind) continue;
    const gpKind = holder.grandparentKind;
    if (gpKind === "cex" || gpKind === "bot") continue;
    if (gpKind === "bridge" || gpKind === "mixer") {
      const gpTime = holder.grandparentAt ?? holder.fundedAt;
      if (gpTime === null || Math.abs(gpTime - refTime) > FRESH_LOOKBACK_SEC) continue;
    }
    const existing = byGrandparent.get(holder.grandparent);
    if (existing) {
      existing.members.push(holder);
      if (!existing.grandparentLabel && holder.grandparentLabel) {
        existing.grandparentLabel = holder.grandparentLabel;
      }
    } else {
      byGrandparent.set(holder.grandparent, {
        grandparent: holder.grandparent,
        grandparentLabel: holder.grandparentLabel,
        grandparentKind: gpKind,
        members: [holder],
      });
    }
  }
  const hop2Groups: Hop2Group[] = [];
  for (const grp of byGrandparent.values()) {
    const distinctParents = new Set(grp.members.map((m) => m.funder).filter(Boolean));
    if (grp.members.length >= 2 && distinctParents.size >= 2) {
      hop2Groups.push(grp);
    }
  }

  // Pre-compute Creator-Ancestor Collusion matches.
  interface CreatorCollusionMatch {
    holder: WorkingHolder;
    isTwoHop: boolean;
    rootAddress: string;
    label: string;
  }
  const creatorCollusionMatches: CreatorCollusionMatch[] = [];
  if (creator) {
    const cf = creatorFunderSummary;
    const cfGpTime = creatorGrandparentAt ?? cf?.fundedAt ?? null;
    const cfGrandparentAllowed =
      cf !== null &&
      cf.grandparent !== null &&
      (cf.grandparentKind === "wallet" ||
        ((cf.grandparentKind === "bridge" || cf.grandparentKind === "mixer") &&
          cfGpTime !== null &&
          Math.abs(cfGpTime - refTime) <= FRESH_LOOKBACK_SEC));

    for (const holder of selected) {
      if (holder.address === creator) continue;
      if (holder.grandparent === creator) {
        creatorCollusionMatches.push({
          holder,
          isTwoHop: true,
          rootAddress: creator,
          label: "2-hop dev tree",
        });
      } else if (cf && cf.kind === "wallet" && holder.funder === cf.address) {
        creatorCollusionMatches.push({
          holder,
          isTwoHop: false,
          rootAddress: cf.address,
          label: "Shared dev funder",
        });
      } else if (cf && cf.kind === "wallet" && holder.grandparent === cf.address) {
        creatorCollusionMatches.push({
          holder,
          isTwoHop: true,
          rootAddress: cf.address,
          label: "2-hop dev tree",
        });
      } else if (cf && cfGrandparentAllowed && cf.grandparent && holder.funder === cf.grandparent) {
        creatorCollusionMatches.push({
          holder,
          isTwoHop: true,
          rootAddress: cf.grandparent,
          label: "2-hop dev tree",
        });
      } else if (cf && cfGrandparentAllowed && cf.grandparent && holder.grandparent === cf.grandparent) {
        // For bridge/mixer grandparent match, ensure holder's grandparent leg is also within 24h window.
        if (cf.grandparentKind === "bridge" || cf.grandparentKind === "mixer") {
          const gpTime = holder.grandparentAt ?? holder.fundedAt;
          if (gpTime === null || Math.abs(gpTime - refTime) > FRESH_LOOKBACK_SEC) continue;
        }
        creatorCollusionMatches.push({
          holder,
          isTwoHop: true,
          rootAddress: cf.grandparent,
          label: "2-hop dev tree",
        });
      }
    }
  }

  // Plan 0%-share hub node injections (prioritized by supply share controlled, capped at MAX_HUB_NODES).
  interface HubCandidate {
    address: string;
    hubLabel: string;
    priority: number;
    weightPct: number;
    roles: Set<HolderRole>;
    funderKind: FunderKind | null;
    funderLabel: string | null;
  }
  const hubCandidates = new Map<string, HubCandidate>();

  const registerHub = (
    addr: string | null | undefined,
    hubLabel: string,
    priority: number,
    weightPct: number,
    extraRole?: HolderRole,
    funderKind: FunderKind | null = null,
    funderLabel: string | null = null,
  ) => {
    if (!canBeHub(addr)) return;
    const prev = hubCandidates.get(addr);
    if (!prev) {
      const roles = new Set<HolderRole>();
      if (extraRole) roles.add(extraRole);
      hubCandidates.set(addr, {
        address: addr,
        hubLabel,
        priority,
        weightPct,
        roles,
        funderKind,
        funderLabel,
      });
    } else {
      prev.weightPct = Math.max(prev.weightPct, weightPct);
      if (priority > prev.priority) {
        prev.hubLabel = hubLabel;
        prev.priority = priority;
      }
      if (extraRole) prev.roles.add(extraRole);
      if (!prev.funderKind && funderKind) prev.funderKind = funderKind;
      if (!prev.funderLabel && funderLabel) prev.funderLabel = funderLabel;
    }
  };

  // Hub A: 0%-balance Creator hub (if linked via transfer, direct funding, funded by a holder, or ancestor collusion).
  if (creator && canBeHub(creator)) {
    const creatorTransfers = transfersToSelectedBySender.get(creator);
    const directFundedHolders = selected.filter((h) => h.funder === creator);
    const creatorFundedByHolder =
      creatorFunderSummary !== null && selectedByAddr.has(creatorFunderSummary.address);
    const creatorLinked =
      (creatorTransfers !== undefined && creatorTransfers.size > 0) ||
      directFundedHolders.length > 0 ||
      creatorFundedByHolder ||
      creatorCollusionMatches.length > 0;
    if (creatorLinked) {
      let weight = 0;
      if (creatorTransfers) {
        for (const toAddr of creatorTransfers.keys()) weight += selectedByAddr.get(toAddr)?.pct ?? 0;
      }
      for (const h of directFundedHolders) weight += h.pct;
      for (const m of creatorCollusionMatches) weight += m.holder.pct;
      if (creatorFunderSummary && selectedByAddr.has(creatorFunderSummary.address)) {
        weight += selectedByAddr.get(creatorFunderSummary.address)?.pct ?? 0;
      }
      registerHub(
        creator,
        "Creator",
        100,
        weight,
        "creator",
      );
      if (creatorTransfers && creatorTransfers.size >= 2) {
        hubCandidates.get(creator)?.roles.add("distributor");
      }
    }
  }

  // Hub B: Distributor hubs (non-selected sender transferred tokens to 2+ selected holders).
  const distributorSenders = new Set<string>();
  for (const [sender, recipients] of transfersToSelectedBySender) {
    if (recipients.size < 2) continue;
    if (!isAddress(sender) || isBurnLike(sender) || excluded?.has(sender)) continue;
    distributorSenders.add(sender);
    let weight = 0;
    for (const toAddr of recipients.keys()) weight += selectedByAddr.get(toAddr)?.pct ?? 0;
    registerHub(sender, "Distributor", 80, weight, "distributor");
  }

  // Hub C: Mother Funder hubs (external private wallet funded 2+ selected holders).
  for (const [funderAddr, members] of byPrivateFunder) {
    if (members.length < 2) continue;
    const weight = members.reduce((sum, m) => sum + m.pct, 0);
    registerHub(funderAddr, "Mother wallet", 60, weight);
  }

  // Hub D: 2-Hop Grandparent hubs.
  for (const grp of hop2Groups) {
    const weight = grp.members.reduce((sum, m) => sum + m.pct, 0);
    const known = KNOWN_FUNDERS.get(grp.grandparent);
    const label = grp.grandparent === creator ? "Creator" : (grp.grandparentLabel ?? known?.label ?? "2-hop mother");
    registerHub(
      grp.grandparent,
      label,
      grp.grandparent === creator ? 100 : 50,
      weight,
      grp.grandparent === creator ? "creator" : undefined,
      grp.grandparentKind,
      grp.grandparentLabel ?? known?.label ?? null,
    );
  }

  // Hub E: Entity hubs (CEX / Bridge / Mixer coordinated 15-min burst).
  for (const burst of entityBursts) {
    if (!burst.anchorFunder) continue;
    const weight = burst.members.reduce((sum, m) => sum + m.pct, 0);
    registerHub(
      burst.anchorFunder,
      burst.entityLabel,
      40,
      weight,
      undefined,
      burst.entityKind,
      burst.entityLabel,
    );
  }

  // Cap injected hub nodes to MAX_HUB_NODES (and total graph size to MAX_TOTAL_NODES).
  const maxHubsAllowed = Math.max(0, Math.min(MAX_HUB_NODES, MAX_TOTAL_NODES - selected.length));
  const keptHubCandidates = [...hubCandidates.values()]
    .sort((a, b) => {
      if (a.address === creator && b.address !== creator) return -1;
      if (b.address === creator && a.address !== creator) return 1;
      return (
        b.weightPct - a.weightPct ||
        b.priority - a.priority ||
        (a.address < b.address ? -1 : a.address > b.address ? 1 : 0)
      );
    })
    .slice(0, maxHubsAllowed);

  const injectedHubs: WorkingHolder[] = keptHubCandidates.map((cand) => {
    const known = KNOWN_FUNDERS.get(cand.address);
    const creatorSlot = cand.address === creator ? positiveInt(input.earlySlots?.get(cand.address)) : null;
    const hubNode: WorkingHolder = {
      address: cand.address,
      pct: 0,
      firstSlot: creatorSlot,
      slotDelta:
        creatorSlot !== null && birthSlot !== null ? Math.max(0, creatorSlot - birthSlot) : null,
      buys: 0,
      sells: 0,
      receivedPct: 0,
      funder: null,
      funderLabel: cand.funderLabel ?? known?.label ?? null,
      funderKind: cand.funderKind ?? known?.kind ?? null,
      fundedAt: null,
      fundedSol: null,
      grandparent: null,
      grandparentLabel: null,
      grandparentKind: null,
      grandparentSol: null,
      grandparentAt: null,
      isHub: true,
      hubLabel: cand.hubLabel,
      hubRoles: [...cand.roles],
    };
    if (cand.address === creator) {
      populateHolderMeta(hubNode);
    }
    return hubNode;
  });

  const allNodes: WorkingHolder[] = [...selected, ...injectedHubs];
  const indexByAddr = new Map<string, number>(allNodes.map((h, i) => [h.address, i]));
  const nodeByAddr = new Map<string, WorkingHolder>(allNodes.map((h) => [h.address, h]));
  const uf = new UnionFind(allNodes.length);

  interface EdgeCandidate {
    from: string;
    to: string;
    kind: ClusterKind;
    label: string;
    rootHint: string | null;
    entityLabel: string | null;
    sol: number | null;
    pct: number | null;
    slot: number | null;
    directed: boolean;
  }

  const rawEdges: EdgeCandidate[] = [];
  const edgeKeys = new Set<string>();

  const addLink = (
    from: string,
    to: string,
    kind: ClusterKind,
    label: string,
    rootHint: string | null = null,
    entityLabel: string | null = null,
    meta: { sol?: number | null; pct?: number | null; slot?: number | null; directed?: boolean } = {},
  ) => {
    const i = indexByAddr.get(from);
    const j = indexByAddr.get(to);
    if (i === undefined || j === undefined || i === j) return;
    uf.union(i, j);
    const directed = meta.directed === true;
    const dedupeKey = directed
      ? `${kind}:${from}->${to}`
      : `${kind}:${from < to ? `${from}|${to}` : `${to}|${from}`}`;
    if (edgeKeys.has(dedupeKey)) return;
    edgeKeys.add(dedupeKey);
    rawEdges.push({
      from,
      to,
      kind,
      label,
      rootHint,
      entityLabel,
      sol: meta.sol ?? null,
      pct: meta.pct !== undefined && meta.pct !== null && meta.pct > 0 ? roundPct(meta.pct) : null,
      slot: meta.slot ?? null,
      directed,
    });
  };

  const hop2TaggedWallets = new Set<string>();
  const syncWaveWallets = new Set<string>();

  // Link 1: Direct SPL transfers (holder -> holder, creator -> holder, and Distributor Hub -> holder).
  const transferAgg = new Map<string, { from: string; to: string; pct: number; slot: number | null }>();
  for (const tr of transfers) {
    if (!indexByAddr.has(tr.from) || !indexByAddr.has(tr.to)) continue;
    let pct = finiteNonNeg(tr.pct, 1000) ?? 0;
    const amt = finiteNonNeg(tr.amount, MAX_SUPPLY);
    if (pct === 0 && amt !== null && amt > 0 && supply !== null && supply > 0) {
      pct = (amt / supply) * 100;
    }
    const slot = positiveInt(tr.slot);
    const key = `${tr.from}->${tr.to}`;
    const prev = transferAgg.get(key);
    if (!prev) {
      transferAgg.set(key, { from: tr.from, to: tr.to, pct, slot });
    } else {
      prev.pct += pct;
      if (slot !== null && (prev.slot === null || slot < prev.slot)) prev.slot = slot;
    }
  }
  for (const agg of transferAgg.values()) {
    const fromNode = nodeByAddr.get(agg.from);
    const base =
      agg.from === creator
        ? "Creator transfer"
        : fromNode?.isHub
          ? "Distributor split"
          : "Direct transfer";
    const label = agg.pct >= 0.05 ? `${base} (${formatPct(agg.pct)}%)` : base;
    addLink(agg.from, agg.to, "transfer", label, agg.from, null, {
      pct: agg.pct > 0 ? agg.pct : null,
      slot: agg.slot,
      directed: true,
    });
  }

  // Link 2: Private SOL funding (direct holder/creator -> holder, Mother Wallet hub -> holders, or fallback peer link).
  for (const holder of selected) {
    if (!holder.funder || holder.funderKind !== "wallet") continue;
    if (indexByAddr.has(holder.funder)) {
      const funderNode = nodeByAddr.get(holder.funder);
      const label =
        holder.funder === creator
          ? "Funded by creator"
          : funderNode?.isHub
            ? "Funded by mother wallet"
            : "Direct SOL funder";
      addLink(holder.funder, holder.address, "funder", label, holder.funder, null, {
        sol: holder.fundedSol,
        directed: true,
      });
    }
  }
  // Direct link if a selected holder funded the creator wallet itself.
  if (
    creator &&
    indexByAddr.has(creator) &&
    creatorFunderSummary &&
    creatorFunderSummary.kind === "wallet" &&
    selectedByAddr.has(creatorFunderSummary.address)
  ) {
    const alsoFundedHolder = creatorCollusionMatches.some(
      (m) => !m.isTwoHop && m.rootAddress === creatorFunderSummary.address,
    );
    addLink(
      creatorFunderSummary.address,
      creator,
      "funder",
      alsoFundedHolder ? "Shared dev funder" : "Funded creator",
      creatorFunderSummary.address,
      null,
      {
        sol: creatorFunderSummary.fundedSol,
        directed: true,
      },
    );
  }
  // Fallback peer-to-peer links only when a shared private funder could not be injected due to MAX_HUB_NODES.
  for (const [funderAddr, members] of byPrivateFunder) {
    if (members.length < 2 || indexByAddr.has(funderAddr)) continue;
    const anchor = members[0];
    for (let k = 1; k < members.length; k++) {
      addLink(anchor.address, members[k].address, "funder", "Shared funder", funderAddr, null, {
        sol: members[k].fundedSol,
        directed: false,
      });
    }
  }

  // Link 3: Same-block launch bundle (2+ holders with slotDelta === 0).
  const block0Holders = selected.filter((h) => h.slotDelta === 0);
  if (block0Holders.length >= 2) {
    const anchor = block0Holders.find((h) => h.address === creator) ?? block0Holders[0];
    for (const member of block0Holders) {
      if (member.address === anchor.address) continue;
      addLink(anchor.address, member.address, "bundle", "Block 0 bundle", anchor.address, null, {
        slot: birthSlot,
        directed: false,
      });
    }
  }

  // Link 4: Coordinated CEX / Bridge / Mixer fresh-wallet bursts (via Entity Hub or fallback peer link).
  for (const burst of entityBursts) {
    if (burst.anchorFunder && indexByAddr.has(burst.anchorFunder)) {
      for (const member of burst.members) {
        addLink(
          burst.anchorFunder,
          member.address,
          "bridge",
          `Coordinated ${burst.entityLabel} funding`,
          burst.anchorFunder,
          burst.entityLabel,
          { sol: member.fundedSol, directed: true },
        );
      }
    } else {
      const anchor = burst.members[0];
      for (let k = 1; k < burst.members.length; k++) {
        addLink(
          anchor.address,
          burst.members[k].address,
          "bridge",
          `Coordinated ${burst.entityLabel} funding`,
          anchor.funder,
          burst.entityLabel,
          { sol: burst.members[k].fundedSol, directed: false },
        );
      }
    }
  }

  // Link 5a: 2-Hop Grandparent Ancestry (2+ holders with different private parent funders sharing a grandparent).
  for (const grp of hop2Groups) {
    const label =
      grp.grandparent === creator
        ? "2-hop dev tree"
        : grp.grandparentLabel
          ? `2-hop via ${grp.grandparentLabel}`
          : "2-hop mother tree";
    for (const member of grp.members) {
      if (member.address !== creator) hop2TaggedWallets.add(member.address);
    }
    if (indexByAddr.has(grp.grandparent)) {
      for (const member of grp.members) {
        addLink(grp.grandparent, member.address, "hop2", label, grp.grandparent, grp.grandparentLabel, {
          sol: member.fundedSol,
          directed: true,
        });
      }
    } else {
      const anchor = grp.members[0];
      for (let k = 1; k < grp.members.length; k++) {
        addLink(anchor.address, grp.members[k].address, "hop2", label, grp.grandparent, grp.grandparentLabel, {
          sol: grp.members[k].fundedSol,
          directed: false,
        });
      }
    }
  }

  // Link 5b: Creator-Ancestor Collusion (creator's funder/grandparent matches a top holder's funder/grandparent).
  if (creator && indexByAddr.has(creator)) {
    for (const match of creatorCollusionMatches) {
      if (match.isTwoHop) {
        hop2TaggedWallets.add(match.holder.address);
        addLink(creator, match.holder.address, "hop2", match.label, match.rootAddress, null, {
          sol: match.holder.fundedSol,
          directed: true,
        });
      } else {
        // Shared private dev funder: if the shared funder hub is already in the graph, connect it to creator too.
        if (indexByAddr.has(match.rootAddress)) {
          addLink(match.rootAddress, creator, "funder", match.label, match.rootAddress, null, {
            sol: creatorFunderSummary?.fundedSol ?? null,
            directed: true,
          });
        } else {
          addLink(creator, match.holder.address, "funder", match.label, match.rootAddress, null, {
            sol: match.holder.fundedSol,
            directed: false,
          });
        }
      }
    }
  }

  // Link 6: Synchronized Post-Launch Entry Waves (3+ non-creator holders buying in the exact same post-launch slot).
  const byPostLaunchSlot = new Map<number, WorkingHolder[]>();
  for (const holder of selected) {
    if (holder.address === creator) continue;
    if (holder.slotDelta === null || holder.slotDelta < 1 || holder.firstSlot === null) continue;
    const group = byPostLaunchSlot.get(holder.firstSlot);
    if (group) group.push(holder);
    else byPostLaunchSlot.set(holder.firstSlot, [holder]);
  }
  for (const [slot, group] of byPostLaunchSlot) {
    if (group.length < SYNC_WAVE_MIN_WALLETS) continue;
    const sorted = [...group].sort((a, b) => b.pct - a.pct || (a.address < b.address ? -1 : 1));
    const anchor = sorted[0];
    const delta = anchor.slotDelta;
    const edgeLabel = delta !== null ? `Same-slot buy wave (+${delta})` : "Same-slot buy wave";
    for (const member of sorted) syncWaveWallets.add(member.address);
    for (let k = 1; k < sorted.length; k++) {
      addLink(anchor.address, sorted[k].address, "sync", edgeLabel, anchor.address, null, {
        slot,
        directed: false,
      });
    }
  }

  // Group nodes by Union-Find connected components.
  const compMembers = new Map<number, WorkingHolder[]>();
  for (let i = 0; i < allNodes.length; i++) {
    const root = uf.find(i);
    const members = compMembers.get(root);
    if (members) members.push(allNodes[i]);
    else compMembers.set(root, [allNodes[i]]);
  }

  const compEdges = new Map<number, EdgeCandidate[]>();
  for (const edge of rawEdges) {
    const idx = indexByAddr.get(edge.from);
    if (idx === undefined) continue;
    const root = uf.find(idx);
    const listForComp = compEdges.get(root);
    if (listForComp) listForComp.push(edge);
    else compEdges.set(root, [edge]);
  }

  interface RawCluster {
    ufRoot: number;
    kind: ClusterKind;
    label: string;
    root: string | null;
    rootLabel: string | null;
    wallets: string[];
    hubAddresses: string[];
    totalPct: number;
    count: number;
    evidence: string;
    windowSec: number | null;
    totalFundedSol: number | null;
    hopDepth: 1 | 2;
  }

  const resolveRootLabel = (rootAddr: string | null, fallbackEntity: string | null = null): string | null => {
    if (!rootAddr) return fallbackEntity;
    if (rootAddr === creator) return "Creator";
    const node = nodeByAddr.get(rootAddr);
    if (node?.hubLabel) return node.hubLabel;
    const known = KNOWN_FUNDERS.get(rootAddr);
    if (known) return known.label;
    return fallbackEntity;
  };

  const rawClusters: RawCluster[] = [];
  const inAnyCluster = new Set<string>();

  for (const [ufRoot, members] of compMembers) {
    const edgesForComp = compEdges.get(ufRoot) ?? [];
    if (edgesForComp.length === 0) continue;

    const realMembers = members
      .filter((m) => !m.isHub)
      .sort((a, b) => b.pct - a.pct || (a.address < b.address ? -1 : a.address > b.address ? 1 : 0));
    const hubMembers = members.filter((m) => m.isHub);
    const hasCreatorInComp = creator !== null && members.some((m) => m.address === creator);

    // Require 2+ real holders, or 1+ real holder directly linked to a 0%-balance creator hub.
    if (realMembers.length < 2 && !(realMembers.length >= 1 && hasCreatorInComp)) continue;

    for (const m of realMembers) inAnyCluster.add(m.address);

    let dominantKind: ClusterKind = "funder";
    let bestPrio = -1;
    for (const e of edgesForComp) {
      const prio = CLUSTER_KIND_PRIORITY[e.kind];
      if (prio > bestPrio) {
        bestPrio = prio;
        dominantKind = e.kind;
      }
    }

    const kindEdges = edgesForComp.filter((e) => e.kind === dominantKind);
    const hopDepth: 1 | 2 = edgesForComp.some((e) => e.kind === "hop2") ? 2 : 1;

    const fundedTimes = realMembers
      .map((m) => m.fundedAt)
      .filter((t): t is number => t !== null);
    const windowSec =
      fundedTimes.length >= 2 ? Math.max(...fundedTimes) - Math.min(...fundedTimes) : null;

    let fundedSolSum = 0;
    for (const m of realMembers) {
      if (m.fundedSol !== null && m.fundedSol > 0) fundedSolSum += m.fundedSol;
    }
    const totalFundedSol = fundedSolSum > 0 ? Math.round(fundedSolSum * 1e4) / 1e4 : null;

    let clusterRoot: string | null = null;
    let rootLabel: string | null = null;
    let label = "Linked wallet cluster";
    let evidence = "";
    const count = realMembers.length;
    const noun = count === 1 ? "wallet" : "wallets";

    if (dominantKind === "transfer") {
      const hasCreatorSource = creator !== null && kindEdges.some((e) => e.from === creator);
      let transferPctSum = 0;
      for (const e of kindEdges) {
        if (e.pct !== null && e.pct > 0) transferPctSum += e.pct;
      }
      if (hasCreatorSource) {
        clusterRoot = creator;
        rootLabel = "Creator";
        label = "Creator transfer cluster";
        evidence =
          transferPctSum >= 0.05
            ? `Creator split ${formatPct(transferPctSum)}% to ${count} ${noun}`
            : `Creator transferred tokens to ${count} ${noun}`;
      } else {
        const outCount = new Map<string, number>();
        for (const e of kindEdges) outCount.set(e.from, (outCount.get(e.from) ?? 0) + 1);
        let topSender: string | null = null;
        let topOut = 0;
        for (const [addr, cnt] of outCount) {
          const isHubTiebreak =
            cnt === topOut && nodeByAddr.get(addr)?.isHub && !nodeByAddr.get(topSender ?? "")?.isHub;
          if (cnt > topOut || isHubTiebreak) {
            topOut = cnt;
            topSender = addr;
          }
        }
        clusterRoot = topSender ?? realMembers[0].address;
        const rootNode = nodeByAddr.get(clusterRoot);
        rootLabel = resolveRootLabel(clusterRoot) ?? (rootNode?.isHub ? "Distributor" : null);
        label = rootNode?.isHub ? "Distributor split cluster" : "Transfer split cluster";
        evidence =
          transferPctSum >= 0.05
            ? `${count} ${noun} linked via ${formatPct(transferPctSum)}% direct transfers`
            : `${count} ${noun} linked via direct token transfers`;
      }
    } else if (dominantKind === "bundle") {
      clusterRoot =
        (creator && members.some((m) => m.address === creator) ? creator : null) ??
        realMembers[0].address;
      rootLabel = clusterRoot === creator ? "Creator" : "Block 0 anchor";
      label = "Block 0 bundle";
      const parts = [`${count} ${noun} bought in launch Block 0`];
      if (totalFundedSol !== null) parts.push(`${formatSolShort(totalFundedSol)} funded`);
      evidence = parts.join(" · ");
    } else if (dominantKind === "hop2") {
      const rootCounts = new Map<string, number>();
      for (const e of kindEdges) {
        if (e.rootHint) rootCounts.set(e.rootHint, (rootCounts.get(e.rootHint) ?? 0) + 1);
      }
      let topRoot: string | null = null;
      let topCount = 0;
      for (const [addr, cnt] of rootCounts) {
        if (cnt > topCount || (cnt === topCount && addr === creator)) {
          topCount = cnt;
          topRoot = addr;
        }
      }
      const gpEntity = kindEdges.find((e) => e.entityLabel)?.entityLabel ?? null;
      const hasDevEdge = kindEdges.some((e) => e.label === "2-hop dev tree") || topRoot === creator;
      clusterRoot = topRoot ?? kindEdges[0]?.rootHint ?? null;
      rootLabel = resolveRootLabel(clusterRoot, gpEntity) ?? "2-hop mother";
      label = hasDevEdge
        ? "2-hop dev cluster"
        : gpEntity
          ? `2-hop ${gpEntity} tree`
          : "2-hop funding tree";
      const parentCount = new Set(realMembers.map((m) => m.funder).filter(Boolean)).size;
      const parts: string[] = [];
      if (hasDevEdge) {
        parts.push(`${count} ${noun} traced 2 hops to creator tree`);
      } else if (gpEntity) {
        parts.push(`${count} ${noun} via ${Math.max(2, parentCount)} parents from ${gpEntity}`);
      } else {
        parts.push(`${count} ${noun} via ${Math.max(2, parentCount)} parents to 1 grandparent`);
      }
      if (totalFundedSol !== null) parts.push(`${formatSolShort(totalFundedSol)} total`);
      evidence = parts.join(" · ");
    } else if (dominantKind === "funder") {
      const rootCounts = new Map<string, number>();
      for (const e of kindEdges) {
        if (e.rootHint) rootCounts.set(e.rootHint, (rootCounts.get(e.rootHint) ?? 0) + 1);
      }
      let topRoot: string | null = null;
      let topCount = 0;
      for (const [addr, cnt] of rootCounts) {
        if (cnt > topCount || (cnt === topCount && addr === creator)) {
          topCount = cnt;
          topRoot = addr;
        }
      }
      const hasDevShared = kindEdges.some((e) => e.label === "Shared dev funder");
      clusterRoot = topRoot ?? kindEdges[0]?.rootHint ?? null;
      rootLabel = resolveRootLabel(clusterRoot) ?? (clusterRoot ? "Mother wallet" : null);
      label =
        clusterRoot === creator
          ? "Creator funded cluster"
          : hasDevShared
            ? "Shared dev funder cluster"
            : "Shared funder cluster";
      const parts: string[] = [];
      if (windowSec !== null) {
        parts.push(`${count} ${noun} funded in ${formatWindowShort(windowSec)}`);
      } else if (clusterRoot === creator) {
        parts.push(`${count} ${noun} funded directly by creator`);
      } else if (hasDevShared) {
        parts.push(`${count} ${noun} share creator funder`);
      } else {
        parts.push(`${count} ${noun} funded by same wallet`);
      }
      if (totalFundedSol !== null) parts.push(`${formatSolShort(totalFundedSol)} total`);
      evidence = parts.join(" · ");
    } else if (dominantKind === "bridge") {
      const entityName = kindEdges.find((e) => e.entityLabel)?.entityLabel ?? "Exchange";
      clusterRoot = kindEdges.find((e) => e.rootHint)?.rootHint ?? null;
      rootLabel = entityName;
      label = `Coordinated ${entityName} cluster`;
      const parts: string[] = [];
      if (windowSec !== null) {
        parts.push(`${count} ${noun} funded from ${entityName} in ${formatWindowShort(windowSec)}`);
      } else {
        parts.push(`${count} ${noun} funded from ${entityName}`);
      }
      if (totalFundedSol !== null) parts.push(`${formatSolShort(totalFundedSol)} total`);
      evidence = parts.join(" · ");
    } else if (dominantKind === "sync") {
      clusterRoot = kindEdges[0]?.rootHint ?? realMembers[0].address;
      const syncSlot = kindEdges.find((e) => e.slot !== null)?.slot ?? realMembers[0].firstSlot;
      const syncDelta =
        syncSlot !== null && birthSlot !== null
          ? Math.max(0, syncSlot - birthSlot)
          : realMembers[0].slotDelta;
      rootLabel = syncDelta !== null ? `Slot +${syncDelta}` : "Sync wave";
      label = "Same-slot buy wave";
      evidence =
        syncDelta !== null
          ? `${count} ${noun} bought in slot +${syncDelta}`
          : `${count} ${noun} bought in same slot`;
    }

    const totalPct = roundPct(realMembers.reduce((sum, m) => sum + m.pct, 0));
    rawClusters.push({
      ufRoot,
      kind: dominantKind,
      label,
      root: clusterRoot,
      rootLabel,
      wallets: realMembers.map((m) => m.address),
      hubAddresses: hubMembers.map((m) => m.address),
      totalPct,
      count,
      evidence,
      windowSec,
      totalFundedSol,
      hopDepth,
    });
  }

  rawClusters.sort(
    (a, b) => b.totalPct - a.totalPct || b.count - a.count || (a.wallets[0] < b.wallets[0] ? -1 : 1),
  );

  const keptClusters = rawClusters.slice(0, MAX_CLUSTERS);
  const clusterIdByAddr = new Map<string, number>();
  const clusterRankByUfRoot = new Map<number, number>();
  const clusters: ForensicsCluster[] = keptClusters.map((cluster, idx) => {
    const id = idx + 1;
    clusterRankByUfRoot.set(cluster.ufRoot, id);
    for (const wallet of cluster.wallets) clusterIdByAddr.set(wallet, id);
    for (const hubAddr of cluster.hubAddresses) clusterIdByAddr.set(hubAddr, id);
    return {
      id,
      kind: cluster.kind,
      label: cluster.label,
      root: cluster.root,
      wallets: cluster.wallets,
      totalPct: cluster.totalPct,
      count: cluster.count,
      rootLabel: cluster.rootLabel,
      evidence: cluster.evidence,
      windowSec: cluster.windowSec,
      totalFundedSol: cluster.totalFundedSol,
      hopDepth: cluster.hopDepth,
    };
  });

  // Prioritize edges from the highest-share clusters and strongest link kinds, capped at MAX_EDGES.
  const sortedEdges = [...rawEdges].sort((a, b) => {
    const ra = clusterRankByUfRoot.get(uf.find(indexByAddr.get(a.from)!)) ?? 999;
    const rb = clusterRankByUfRoot.get(uf.find(indexByAddr.get(b.from)!)) ?? 999;
    if (ra !== rb) return ra - rb;
    return CLUSTER_KIND_PRIORITY[b.kind] - CLUSTER_KIND_PRIORITY[a.kind];
  });

  const edges: ForensicsEdge[] = sortedEdges.slice(0, MAX_EDGES).map((edge) => ({
    from: edge.from,
    to: edge.to,
    kind: edge.kind,
    label: edge.label,
    sol: edge.sol,
    pct: edge.pct,
    slot: edge.slot,
    directed: edge.directed,
  }));

  const activeEdgeEndpoints = new Set<string>();
  for (const edge of edges) {
    activeEdgeEndpoints.add(edge.from);
    activeEdgeEndpoints.add(edge.to);
  }

  // Build final ForensicsNode list: all real top holders + actively connected 0%-share hub nodes.
  const nodes: ForensicsNode[] = allNodes
    .filter((h) => !h.isHub || activeEdgeEndpoints.has(h.address))
    .map((h) => {
      const roles: HolderRole[] = [];
      const addRole = (r: HolderRole) => {
        if (!roles.includes(r)) roles.push(r);
      };
      const isCreator = creator !== null && h.address === creator;

      if (h.isHub) {
        if (isCreator) addRole("creator");
        for (const hr of h.hubRoles) addRole(hr);
        if (clusterIdByAddr.has(h.address)) addRole("cluster");
      } else {
        if (isCreator) addRole("creator");
        if (h.slotDelta === 0 && !isCreator) addRole("bundler");
        if (h.slotDelta !== null && h.slotDelta >= 1 && h.slotDelta <= DELAYED_MAX_SLOTS) addRole("delayed");
        if (
          !isCreator &&
          ((h.buys === 0 && h.pct >= HIDDEN_MIN_PCT && hasWholeBuysData) || h.receivedPct >= HIDDEN_MIN_PCT)
        ) {
          addRole("hidden");
        }
        if (
          h.fundedAt !== null &&
          refTime !== null &&
          h.fundedAt >= refTime - FRESH_LOOKBACK_SEC &&
          h.fundedAt <= refTime + FRESH_AFTER_LAUNCH_SEC
        ) {
          addRole("fresh");
        }
        if (h.funderKind === "bridge" || h.funderKind === "mixer" || coordinatedBridgeWallets.has(h.address)) {
          addRole("bridge");
        }
        if (hop2TaggedWallets.has(h.address)) addRole("hop2");
        if (syncWaveWallets.has(h.address)) addRole("sync");
        if (distributorSenders.has(h.address) && !isCreator) addRole("distributor");
        if (inAnyCluster.has(h.address)) addRole("cluster");
      }

      return {
        address: h.address,
        pct: h.pct,
        roles,
        clusterId: clusterIdByAddr.get(h.address) ?? null,
        funder: h.funder,
        funderLabel: h.funderLabel,
        funderKind: h.funderKind,
        fundedAt: h.fundedAt,
        slotDelta: h.slotDelta,
        buys: h.buys,
        receivedPct: h.receivedPct,
        sells: h.sells,
        fundedSol: h.fundedSol,
        grandparent: h.grandparent,
        grandparentLabel: h.grandparentLabel,
        grandparentKind: h.grandparentKind,
        grandparentSol: h.grandparentSol,
        grandparentAt: h.grandparentAt,
        firstSlot: h.firstSlot,
        isHub: h.isHub,
        hubLabel: h.hubLabel,
      };
    });

  const holderNodes = nodes.filter((n) => !n.isHub);

  const clusteredPct = roundPct(
    holderNodes.reduce((sum, node) => (inAnyCluster.has(node.address) ? sum + node.pct : sum), 0),
  );

  const cabalPct = roundPct(
    holderNodes.reduce(
      (sum, node) => (node.roles.some((r) => CABAL_ROLES.has(r)) ? sum + node.pct : sum),
      0,
    ),
  );

  return {
    birthSlot,
    analyzedHolders: holderNodes.length,
    block0Bundlers: makeBucket(holderNodes, "bundler"),
    delayedBundlers: makeBucket(holderNodes, "delayed"),
    hiddenSplits: makeBucket(holderNodes, "hidden"),
    freshWallets: makeBucket(holderNodes, "fresh"),
    bridgeFunded: makeBucket(holderNodes, "bridge"),
    clusteredPct,
    clusters,
    nodes,
    edges,
    cabalPct,
    multiHopTrees: makeBucket(holderNodes, "hop2"),
    syncWaves: makeBucket(holderNodes, "sync"),
    creatorFunder: creatorFunderSummary,
  };
}
