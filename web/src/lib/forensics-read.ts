// Pure on-chain funding graph, bundler, hidden-split, and bridge/mixer forensics engine.
// Runs directly in Node tests and server routes without `server-only` or `@solana/web3.js`.

export type HolderRole = "creator" | "bundler" | "delayed" | "hidden" | "fresh" | "bridge" | "cluster";
export type ClusterKind = "bundle" | "transfer" | "funder" | "bridge";
export type FunderKind = "cex" | "bridge" | "mixer" | "wallet";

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
}

export interface ForensicsEdge {
  from: string;
  to: string;
  kind: ClusterKind;
  label: string;
}

export interface ForensicsCluster {
  id: number;
  kind: ClusterKind;
  label: string;
  root: string | null;
  wallets: string[];
  totalPct: number;
  count: number;
}

export interface ForensicsBucket {
  count: number;
  pct: number;
  wallets: string[];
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
}

export interface KnownFunderInfo {
  label: string;
  kind: "cex" | "bridge" | "mixer";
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

export interface NodeForensics {
  whole: boolean;
  birthSlot: number | null;
  maker: string | null;
  supply: number | null;
  wallets: NodeForensicsWallet[];
  transfers: NodeForensicsTransfer[];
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
  earlySlots?: ReadonlyMap<string, number>;
  excludeOwners?: ReadonlySet<string>;
  nowSec?: number;
}

const SYSTEM_PROGRAM = "11111111111111111111111111111111";
const INCINERATOR_ADDRESS = "1nc1nerator11111111111111111111111111111111";
const DEAD_PREFIX = /^dead/i;
const ADDRESS_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

const MAX_NODES = 30;
const MAX_CLUSTERS = 12;
const MAX_EDGES = 80;
const MAX_SUPPLY = 1e24;
const LAMPORTS_PER_SOL = 1_000_000_000;

const FRESH_LOOKBACK_SEC = 86_400;
const FRESH_AFTER_LAUNCH_SEC = 300;
const CEX_BURST_WINDOW_SEC = 900;
const DELAYED_MAX_SLOTS = 8;
const HIDDEN_MIN_PCT = 0.05;

/**
 * Verified public Solana mainnet hot wallets, instant exchangers, cross-chain bridge programs/solvers,
 * and shielded privacy pools/programs.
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

  // Shielded privacy pools and mixers on Solana
  ["4AV2Qzp3N4c9RfzyEbNZs2wqWfW4EwKnnxFAZCndvfGh", { label: "Privacy Cash", kind: "mixer" }],
  ["9fhQBbumKEFuXtMBDw8AaQyAjCorLGJQiS3skWZdQyQD", { label: "Privacy Cash", kind: "mixer" }],
  ["4CgyHKuP6yi1vbmcdsArngEKcETR4nZupqYEMk2hEoQd", { label: "Elusiv", kind: "mixer" }],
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

  return {
    whole,
    birthSlot,
    maker,
    supply,
    wallets: [...walletMap.values()],
    transfers,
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
      if (!info || info.kind === "cex") return;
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
  receivedPct: number;
  funder: string | null;
  funderLabel: string | null;
  funderKind: FunderKind | null;
  fundedAt: number | null;
}

const CLUSTER_KIND_PRIORITY: Record<ClusterKind, number> = {
  transfer: 4,
  bundle: 3,
  funder: 2,
  bridge: 1,
};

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
    if (!node.roles.includes(role)) continue;
    wallets.push(node.address);
    pctSum += node.pct;
  }
  return {
    count: wallets.length,
    pct: roundPct(pctSum),
    wallets,
  };
}

/**
 * Runs Union-Find clustering and holder-role forensics over up to 30 top non-market holders using
 * 4 real on-chain link signals: direct transfers, shared private funders, Block-0 launch bundles,
 * and coordinated 15-minute CEX/bridge/mixer fresh-wallet funding bursts.
 */
export function analyzeForensics(input: ForensicsInput): ForensicsReport {
  const creator = isAddress(input.creator) && !isBurnLike(input.creator) ? input.creator : null;
  const birthSlot = positiveInt(input.birthSlot);
  const madeAtSec = toUnixSeconds(input.madeAt);
  const refTime = madeAtSec ?? toUnixSeconds(input.nowSec) ?? Math.floor(Date.now() / 1000);
  const supply = finiteNonNeg(input.supply, MAX_SUPPLY);
  const hasWholeBuysData = input.hasWholeBuysData === true;
  const excluded = input.excludeOwners;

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
        receivedPct: roundPct(receivedPct),
        funder: null,
        funderLabel: null,
        funderKind: null,
        fundedAt: null,
      });
    } else {
      prev.pct = roundPct(prev.pct + pct);
      if (firstSlot !== null && (prev.firstSlot === null || firstSlot < prev.firstSlot)) {
        prev.firstSlot = firstSlot;
      }
      prev.buys = Math.max(prev.buys, buys);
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

  // Select top 30 non-market holders sorted by share descending.
  let selected = [...merged.values()]
    .sort((a, b) => b.pct - a.pct || (a.address < b.address ? -1 : a.address > b.address ? 1 : 0))
    .slice(0, MAX_NODES);

  // Attach funder data and slotDelta to every selected holder.
  const populateHolderMeta = (holder: WorkingHolder) => {
    const fInfo = getFunderInfo(input.funders, holder.address);
    if (fInfo && isAddress(fInfo.funder)) {
      holder.funder = fInfo.funder;
      holder.fundedAt = toUnixSeconds(fInfo.fundedAt);
      const known = KNOWN_FUNDERS.get(fInfo.funder);
      holder.funderLabel = fInfo.funderLabel ?? known?.label ?? null;
      holder.funderKind = fInfo.funderKind ?? known?.kind ?? "wallet";
    } else if (fInfo) {
      holder.fundedAt = toUnixSeconds(fInfo.fundedAt);
      holder.funderLabel = fInfo.funderLabel ?? null;
      holder.funderKind = fInfo.funderKind ?? null;
    }

    if (birthSlot !== null && holder.firstSlot !== null) {
      holder.slotDelta = holder.firstSlot >= birthSlot ? holder.firstSlot - birthSlot : 0;
    } else {
      holder.slotDelta = null;
    }
  };
  for (const holder of selected) populateHolderMeta(holder);

  // If creator sold to 0% (absent from top holders) yet directly transferred tokens or funded SOL to a top holder,
  // include creator as a 0%-share hub node so direct creator-to-wallet edges stay intact in the graph.
  if (creator && !excluded?.has(creator) && !selected.some((h) => h.address === creator)) {
    const selectedSet = new Set(selected.map((h) => h.address));
    const creatorLinked =
      transfers.some((tr) => tr.from === creator && selectedSet.has(tr.to)) ||
      selected.some((h) => h.funder === creator);
    if (creatorLinked) {
      const creatorSlot = positiveInt(input.earlySlots?.get(creator));
      const creatorNode: WorkingHolder = {
        address: creator,
        pct: 0,
        firstSlot: creatorSlot,
        slotDelta: birthSlot !== null && creatorSlot !== null ? Math.max(0, creatorSlot - birthSlot) : null,
        buys: 0,
        receivedPct: 0,
        funder: null,
        funderLabel: null,
        funderKind: null,
        fundedAt: null,
      };
      populateHolderMeta(creatorNode);
      if (selected.length >= MAX_NODES) selected = selected.slice(0, MAX_NODES - 1);
      selected.push(creatorNode);
    }
  }

  if (selected.length === 0) {
    const emptyBucket: ForensicsBucket = { count: 0, pct: 0, wallets: [] };
    return {
      birthSlot,
      analyzedHolders: 0,
      block0Bundlers: { ...emptyBucket, wallets: [] },
      delayedBundlers: { ...emptyBucket, wallets: [] },
      hiddenSplits: { ...emptyBucket, wallets: [] },
      freshWallets: { ...emptyBucket, wallets: [] },
      bridgeFunded: { ...emptyBucket, wallets: [] },
      clusteredPct: 0,
      clusters: [],
      nodes: [],
      edges: [],
    };
  }

  const indexByAddr = new Map<string, number>(selected.map((h, i) => [h.address, i]));
  const uf = new UnionFind(selected.length);

  interface EdgeCandidate {
    from: string;
    to: string;
    kind: ClusterKind;
    label: string;
    rootHint: string | null;
    entityLabel: string | null;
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
  ) => {
    const i = indexByAddr.get(from);
    const j = indexByAddr.get(to);
    if (i === undefined || j === undefined || i === j) return;
    uf.union(i, j);
    const dedupeKey =
      kind === "transfer"
        ? `transfer:${from}->${to}`
        : `${kind}:${from < to ? `${from}|${to}` : `${to}|${from}`}`;
    if (edgeKeys.has(dedupeKey)) return;
    edgeKeys.add(dedupeKey);
    rawEdges.push({ from, to, kind, label, rootHint, entityLabel });
  };

  // Link 1: Direct wallet-to-wallet SPL transfer edges (both endpoints in graph, or from === creator).
  const transferAgg = new Map<string, { from: string; to: string; pct: number }>();
  for (const tr of transfers) {
    if (!indexByAddr.has(tr.from) || !indexByAddr.has(tr.to)) continue;
    let pct = finiteNonNeg(tr.pct, 1000) ?? 0;
    const amt = finiteNonNeg(tr.amount, MAX_SUPPLY);
    if (pct === 0 && amt !== null && amt > 0 && supply !== null && supply > 0) {
      pct = (amt / supply) * 100;
    }
    const key = `${tr.from}->${tr.to}`;
    const prev = transferAgg.get(key);
    if (!prev) transferAgg.set(key, { from: tr.from, to: tr.to, pct });
    else prev.pct += pct;
  }
  for (const agg of transferAgg.values()) {
    const base = agg.from === creator ? "Creator transfer" : "Direct transfer";
    const label = agg.pct >= 0.05 ? `${base} (${formatPct(agg.pct)}%)` : base;
    addLink(agg.from, agg.to, "transfer", label, agg.from, null);
  }

  // Link 2: Shared private SOL funder (non-CEX, non-bridge, non-mixer) or funded directly by creator / another holder.
  const byPrivateFunder = new Map<string, WorkingHolder[]>();
  for (const holder of selected) {
    if (!holder.funder) continue;
    if (holder.funderKind === "cex" || holder.funderKind === "bridge" || holder.funderKind === "mixer") continue;

    // Direct holder-to-holder or creator-to-holder funding link.
    if (indexByAddr.has(holder.funder)) {
      const label = holder.funder === creator ? "Funded by creator" : "Direct SOL funder";
      addLink(holder.funder, holder.address, "funder", label, holder.funder, null);
    }

    const group = byPrivateFunder.get(holder.funder);
    if (group) group.push(holder);
    else byPrivateFunder.set(holder.funder, [holder]);
  }
  for (const [funderAddr, members] of byPrivateFunder) {
    if (members.length < 2) continue;
    // If funder itself is already in the graph, direct edges from funder already connected all members.
    if (indexByAddr.has(funderAddr)) continue;
    const anchor = members[0]; // already sorted by pct descending
    for (let k = 1; k < members.length; k++) {
      addLink(anchor.address, members[k].address, "funder", "Shared funder", funderAddr, null);
    }
  }

  // Link 3: Same-block launch bundle (2+ holders with slotDelta === 0).
  const block0Holders = selected.filter((h) => h.slotDelta === 0);
  if (block0Holders.length >= 2) {
    const anchor =
      block0Holders.find((h) => h.address === creator) ??
      block0Holders[0];
    for (const member of block0Holders) {
      if (member.address === anchor.address) continue;
      addLink(anchor.address, member.address, "bundle", "Block 0 bundle", anchor.address, null);
    }
  }

  // Link 4: Coordinated CEX / Bridge / Mixer fresh-wallet burst (2+ fresh wallets funded by the same
  // exchange/bridge/mixer within a 15-minute window around launch).
  const coordinatedBridgeWallets = new Set<string>();
  const byEntity = new Map<string, { label: string; holders: WorkingHolder[] }>();
  for (const holder of selected) {
    if (holder.funderKind !== "cex" && holder.funderKind !== "bridge" && holder.funderKind !== "mixer") continue;
    if (holder.fundedAt === null) continue;
    // Must be funded within 24h of launch (or reference time) to prevent matching ancient exchange withdrawals.
    if (refTime !== null && Math.abs(holder.fundedAt - refTime) > FRESH_LOOKBACK_SEC) continue;

    const entityLabel = holder.funderLabel ?? holder.funder ?? "Exchange";
    const entityKey = `${holder.funderKind}:${entityLabel}`;
    const existing = byEntity.get(entityKey);
    if (existing) existing.holders.push(holder);
    else byEntity.set(entityKey, { label: entityLabel, holders: [holder] });
  }

  for (const { label: entityLabel, holders: group } of byEntity.values()) {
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
        const anchor = burst[0];
        for (const member of burst) coordinatedBridgeWallets.add(member.address);
        for (let k = 1; k < burst.length; k++) {
          addLink(
            anchor.address,
            burst[k].address,
            "bridge",
            `Coordinated ${entityLabel} funding`,
            anchor.funder,
            entityLabel,
          );
        }
        start = end;
      } else {
        start++;
      }
    }
  }

  // Group nodes by Union-Find connected components.
  const compMembers = new Map<number, WorkingHolder[]>();
  for (let i = 0; i < selected.length; i++) {
    const root = uf.find(i);
    const members = compMembers.get(root);
    if (members) members.push(selected[i]);
    else compMembers.set(root, [selected[i]]);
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
    wallets: string[];
    totalPct: number;
    count: number;
  }

  const rawClusters: RawCluster[] = [];
  const inAnyCluster = new Set<string>();

  for (const [ufRoot, members] of compMembers) {
    if (members.length < 2) continue;
    members.sort((a, b) => b.pct - a.pct || (a.address < b.address ? -1 : a.address > b.address ? 1 : 0));
    for (const m of members) inAnyCluster.add(m.address);

    const edgesForComp = compEdges.get(ufRoot) ?? [];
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
    let clusterRoot: string | null = null;
    let label = "Linked wallet cluster";

    if (dominantKind === "transfer") {
      const hasCreatorSource = creator !== null && kindEdges.some((e) => e.from === creator);
      if (hasCreatorSource) {
        clusterRoot = creator;
        label = "Creator transfer cluster";
      } else {
        const outCount = new Map<string, number>();
        for (const e of kindEdges) outCount.set(e.from, (outCount.get(e.from) ?? 0) + 1);
        let topSender: string | null = null;
        let topOut = 0;
        for (const [addr, cnt] of outCount) {
          if (cnt > topOut) {
            topOut = cnt;
            topSender = addr;
          }
        }
        clusterRoot = topSender ?? members[0].address;
        label = "Transfer split cluster";
      }
    } else if (dominantKind === "bundle") {
      clusterRoot =
        (creator && members.some((m) => m.address === creator) ? creator : null) ??
        members[0].address;
      label = "Block 0 bundle";
    } else if (dominantKind === "funder") {
      const rootCounts = new Map<string, number>();
      for (const e of kindEdges) {
        if (e.rootHint) rootCounts.set(e.rootHint, (rootCounts.get(e.rootHint) ?? 0) + 1);
      }
      let topRoot: string | null = null;
      let topCount = 0;
      for (const [addr, cnt] of rootCounts) {
        if (cnt > topCount) {
          topCount = cnt;
          topRoot = addr;
        }
      }
      clusterRoot = topRoot ?? kindEdges[0]?.rootHint ?? null;
      label = clusterRoot && clusterRoot === creator ? "Creator funded cluster" : "Shared funder cluster";
    } else if (dominantKind === "bridge") {
      const entityName = kindEdges.find((e) => e.entityLabel)?.entityLabel ?? "Exchange";
      clusterRoot = kindEdges.find((e) => e.rootHint)?.rootHint ?? null;
      label = `Coordinated ${entityName} cluster`;
    }

    const totalPct = roundPct(members.reduce((sum, m) => sum + m.pct, 0));
    rawClusters.push({
      ufRoot,
      kind: dominantKind,
      label,
      root: clusterRoot,
      wallets: members.map((m) => m.address),
      totalPct,
      count: members.length,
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
    return {
      id,
      kind: cluster.kind,
      label: cluster.label,
      root: cluster.root,
      wallets: cluster.wallets,
      totalPct: cluster.totalPct,
      count: cluster.count,
    };
  });

  // Build final ForensicsNode list sorted by pct descending.
  const nodes: ForensicsNode[] = selected.map((h) => {
    const roles: HolderRole[] = [];
    const isCreator = creator !== null && h.address === creator;
    if (isCreator) roles.push("creator");
    if (h.slotDelta === 0 && !isCreator) roles.push("bundler");
    if (h.slotDelta !== null && h.slotDelta >= 1 && h.slotDelta <= DELAYED_MAX_SLOTS) roles.push("delayed");
    if (
      !isCreator &&
      ((h.buys === 0 && h.pct >= HIDDEN_MIN_PCT && hasWholeBuysData) || h.receivedPct >= HIDDEN_MIN_PCT)
    ) {
      roles.push("hidden");
    }
    if (
      h.fundedAt !== null &&
      refTime !== null &&
      h.fundedAt >= refTime - FRESH_LOOKBACK_SEC &&
      h.fundedAt <= refTime + FRESH_AFTER_LAUNCH_SEC
    ) {
      roles.push("fresh");
    }
    if (h.funderKind === "bridge" || h.funderKind === "mixer" || coordinatedBridgeWallets.has(h.address)) {
      roles.push("bridge");
    }
    if (inAnyCluster.has(h.address)) roles.push("cluster");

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
    };
  });

  // Prioritize edges from the highest-share clusters and strongest link kinds, capped at 80.
  const sortedEdges = [...rawEdges].sort((a, b) => {
    const ra = clusterRankByUfRoot.get(uf.find(indexByAddr.get(a.from)!)) ?? 999;
    const rb = clusterRankByUfRoot.get(uf.find(indexByAddr.get(b.from)!)) ?? 999;
    if (ra !== rb) return ra - rb;
    return CLUSTER_KIND_PRIORITY[b.kind] - CLUSTER_KIND_PRIORITY[a.kind];
  });

  const edges: ForensicsEdge[] = sortedEdges.slice(0, MAX_EDGES).map(({ from, to, kind, label }) => ({
    from,
    to,
    kind,
    label,
  }));

  const clusteredPct = roundPct(
    nodes.reduce((sum, node) => (inAnyCluster.has(node.address) ? sum + node.pct : sum), 0),
  );

  return {
    birthSlot,
    analyzedHolders: nodes.length,
    block0Bundlers: makeBucket(nodes, "bundler"),
    delayedBundlers: makeBucket(nodes, "delayed"),
    hiddenSplits: makeBucket(nodes, "hidden"),
    freshWallets: makeBucket(nodes, "fresh"),
    bridgeFunded: makeBucket(nodes, "bridge"),
    clusteredPct,
    clusters,
    nodes,
    edges,
  };
}
