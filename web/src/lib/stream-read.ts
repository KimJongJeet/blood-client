// Pure Blood real-time stream & WebSocket protocol module.
// Kept free of `server-only` and `@solana/web3.js` so Node unit tests and browser clients import it directly.

import { clientName } from "./clients.ts";
import { KNOWN_FUNDERS, type FunderKind } from "./forensics-read.ts";
import { count, plain, short } from "./format.ts";
import { describeTradeOrigin, maskProofShort, toMaskKindCode, toOriginCode } from "./trade-origin.ts";

export type StreamChannel = "blocks" | "swaps" | "spoofs" | "fundings" | "fees";
export type StreamEventChannel = StreamChannel | "slot";
export type StreamSource = "sse" | "ws";
export type WsSubscribeMethod = "slotSubscribe" | "blockSubscribe" | "signatureSubscribe";

export const ALL_STREAM_CHANNELS: readonly StreamChannel[] = [
  "blocks",
  "swaps",
  "spoofs",
  "fundings",
  "fees",
] as const;

export const DEFAULT_WS_URL =
  (typeof process !== "undefined" && process.env.NEXT_PUBLIC_WS_URL?.trim()) ||
  "wss://rpc.bloodclient.app/ws";
export const LOCAL_WS_URL = "ws://127.0.0.1:4790/ws";

const CHANNEL_SET = new Set<string>(ALL_STREAM_CHANNELS);
const MAX_SEEN_IDS = 1_000;
const SYSTEM_PROGRAM = "11111111111111111111111111111111";
const ADDRESS_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const LAMPORTS_PER_SOL = 1_000_000_000;
const MAX_AMOUNT = 1e15;

export interface StreamFees {
  economy: number;
  standard: number;
  fast: number;
  turbo: number;
  ultra: number;
}

export interface StreamEvent {
  id: string;
  channel: StreamEventChannel;
  slot: number;
  at: number;
  source: StreamSource;
  summary: string;
  payload: Record<string, unknown>;
}

export type WsParsedMessage =
  | StreamEvent
  | { ackId: number; subscriptionId: number }
  | { error: string }
  | null;

type Raw = Record<string, unknown>;
type TxKind = "buy" | "sell" | "create" | "funding" | "transfer" | "other";

const VALID_TX_KINDS = new Set<TxKind>(["buy", "sell", "create", "funding", "transfer", "other"]);
const VALID_FUNDER_KINDS = new Set<FunderKind>(["cex", "bridge", "mixer", "bot", "wallet"]);

function record(value: unknown): Raw {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Raw) : {};
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function positiveInt(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
  const n = Math.floor(value);
  return n > 0 && Number.isSafeInteger(n) ? n : null;
}

function nonNegIntOrNull(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  const n = Math.floor(value);
  return Number.isSafeInteger(n) ? n : null;
}

function nonNegNum(value: unknown, max = MAX_AMOUNT): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > max) return null;
  return value;
}

function cleanText(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const cleaned = plain(value, max);
  return cleaned.length > 0 ? cleaned : null;
}

function cleanSig(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed.length < 8 || trimmed.length > 128 || /\s/.test(trimmed)) return null;
  return trimmed;
}

function isAddress(value: unknown): value is string {
  return typeof value === "string" && ADDRESS_RE.test(value);
}

function isNonSystemAddress(value: unknown): value is string {
  return isAddress(value) && value !== SYSTEM_PROGRAM;
}

function toUnixMs(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
  return value > 1e12 ? Math.round(value) : Math.round(value * 1000);
}

function coerceFunderKind(value: unknown): FunderKind | null {
  return typeof value === "string" && VALID_FUNDER_KINDS.has(value as FunderKind) ? (value as FunderKind) : null;
}

function coerceTxKind(value: unknown, buyFlag?: unknown): TxKind {
  if (typeof value === "number") {
    switch (value) {
      case 1:
        return "buy";
      case 2:
        return "sell";
      case 3:
        return "create";
      case 4:
        return "funding";
      case 5:
        return "transfer";
      default:
        return "other";
    }
  }
  if (typeof value === "string") {
    const low = value.trim().toLowerCase();
    if (low === "birth" || low === "launch") return "create";
    if (low === "fund") return "funding";
    if (VALID_TX_KINDS.has(low as TxKind)) return low as TxKind;
  }
  if (typeof buyFlag === "boolean") return buyFlag ? "buy" : "sell";
  if (buyFlag === 1) return "buy";
  if (buyFlag === 0) return "sell";
  return "other";
}

function formatSol(sol: number): string {
  if (sol >= 100) return sol.toLocaleString("en-US", { maximumFractionDigits: 1 });
  if (sol >= 1) return sol.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  if (sol >= 0.01) return sol.toLocaleString("en-US", { minimumFractionDigits: 3, maximumFractionDigits: 3 });
  return sol.toLocaleString("en-US", { maximumFractionDigits: 4 });
}

function formatCompactFee(microLamports: number): string {
  if (microLamports >= 1_000_000) return `${(microLamports / 1_000_000).toFixed(1)}M`;
  if (microLamports >= 1_000) return `${Math.round(microLamports / 1_000)}k`;
  return String(Math.round(microLamports));
}

function markSeen(seenIds: Set<string>, id: string): boolean {
  if (seenIds.has(id)) return false;
  seenIds.add(id);
  while (seenIds.size > MAX_SEEN_IDS) {
    const oldest = seenIds.values().next().value;
    if (oldest === undefined) break;
    seenIds.delete(oldest);
  }
  return true;
}

/**
 * Parses a comma-separated `?channels=` query string into a validated channel set.
 * Defaults to all 5 channels when omitted, empty, or containing only unknown tokens.
 */
export function parseChannels(raw: string | null | undefined): Set<StreamChannel> {
  if (typeof raw !== "string" || raw.trim().length === 0) {
    return new Set<StreamChannel>(ALL_STREAM_CHANNELS);
  }
  const out = new Set<StreamChannel>();
  for (const piece of raw.split(",")) {
    const token = piece.trim().toLowerCase();
    if (CHANNEL_SET.has(token)) {
      out.add(token as StreamChannel);
    }
  }
  return out.size > 0 ? out : new Set<StreamChannel>(ALL_STREAM_CHANNELS);
}

/** Extracts validated priority-fee tiers from a raw fees object, or null when absent/invalid. */
export function extractStreamFees(raw: unknown): StreamFees | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = record(raw);
  const economy = nonNegNum(obj.economy);
  const standard = nonNegNum(obj.standard);
  const fast = nonNegNum(obj.fast);
  const turbo = nonNegNum(obj.turbo);
  const ultra = nonNegNum(obj.ultra);
  if (economy === null && standard === null && fast === null && turbo === null && ultra === null) {
    return null;
  }
  return {
    economy: Math.round(economy ?? 0),
    standard: Math.round(standard ?? 0),
    fast: Math.round(fast ?? 0),
    turbo: Math.round(turbo ?? 0),
    ultra: Math.round(ultra ?? 0),
  };
}

/** Extracts the highest known slot from a `/market/rpc/stream`, `/market/explorer/overview`, or `/live` snapshot. */
export function extractSnapshotSlot(snapshot: unknown): number {
  const snap = record(snapshot);
  let best = positiveInt(snap.slot) ?? 0;

  const blockEntries = Array.isArray(snap.blocks)
    ? snap.blocks
    : Array.isArray(snap.past)
      ? snap.past
      : [];
  for (const entry of blockEntries) {
    const slot = Array.isArray(entry) ? positiveInt(entry[0]) : positiveInt(record(entry).slot);
    if (slot !== null && slot > best) best = slot;
  }

  const liveBlock = record(snap.block);
  const activeSlot = positiveInt(liveBlock.slot);
  if (activeSlot !== null && activeSlot > best) best = activeSlot;

  return best;
}

interface ParsedBlock {
  slot: number;
  parent: number | null;
  at: number | null;
  lateMs: number | null;
  txCount: number | null;
  ran: number | null;
  passed: number | null;
  execUs: number | null;
  verifyMs: number | null;
  births: number;
  swaps: number;
  fundings: number;
  maskedCount: number;
  hash: string | null;
  leader: string | null;
  leaderName: string | null;
  shreds: number | null;
  signatures: number | null;
}

function parseBadge(badge: unknown): { leader: string | null; leaderName: string | null } {
  if (!Array.isArray(badge)) return { leader: null, leaderName: null };
  const leader = isAddress(badge[1]) ? badge[1] : cleanText(badge[1], 64);
  const clientCode = typeof badge[2] === "number" && Number.isFinite(badge[2]) ? badge[2] : null;
  const leaderName = clientCode !== null ? clientName(clientCode) : null;
  return { leader, leaderName };
}

function parseBlockEntry(entry: unknown): ParsedBlock | null {
  if (Array.isArray(entry)) {
    const slot = positiveInt(entry[0]);
    if (slot === null) return null;

    // `/live` Past tuple: [slot, hash, badge, shreds, txCount, sigs, at, lateMs, parent]
    if (typeof entry[1] === "string") {
      const hash = cleanText(entry[1], 64);
      const { leader, leaderName } = parseBadge(entry[2]);
      return {
        slot,
        parent: positiveInt(entry[8]),
        at: toUnixMs(entry[6]),
        lateMs: nonNegIntOrNull(entry[7]),
        txCount: nonNegIntOrNull(entry[4]),
        ran: null,
        passed: null,
        execUs: null,
        verifyMs: null,
        births: 0,
        swaps: 0,
        fundings: 0,
        maskedCount: 0,
        hash: hash === SYSTEM_PROGRAM ? null : hash,
        leader,
        leaderName,
        shreds: nonNegIntOrNull(entry[3]),
        signatures: nonNegIntOrNull(entry[5]),
      };
    }

    // Blood SVM 13-element block tuple:
    // [slot, parent, at, lateMs, txCount, ran, passed, execUs, births, swaps, fundings, maskedCount, hash?]
    const rawHash = cleanText(entry[12], 64);
    return {
      slot,
      parent: positiveInt(entry[1]),
      at: toUnixMs(entry[2]),
      lateMs: nonNegIntOrNull(entry[3]),
      txCount: nonNegIntOrNull(entry[4]),
      ran: nonNegIntOrNull(entry[5]),
      passed: nonNegIntOrNull(entry[6]),
      execUs: nonNegIntOrNull(entry[7]),
      verifyMs: null,
      births: nonNegIntOrNull(entry[8]) ?? 0,
      swaps: nonNegIntOrNull(entry[9]) ?? 0,
      fundings: nonNegIntOrNull(entry[10]) ?? 0,
      maskedCount: nonNegIntOrNull(entry[11]) ?? 0,
      hash: rawHash === SYSTEM_PROGRAM ? null : rawHash,
      leader: null,
      leaderName: null,
      shreds: null,
      signatures: null,
    };
  }

  if (!entry || typeof entry !== "object") return null;
  const obj = record(entry);
  const slot = positiveInt(obj.slot);
  if (slot === null) return null;
  const rawHash = cleanText(obj.hash ?? obj.blockhash ?? obj.id, 64);

  return {
    slot,
    parent: positiveInt(obj.parent ?? obj.parentSlot),
    at: toUnixMs(obj.at ?? obj.made ?? obj.blockTime),
    lateMs: nonNegIntOrNull(obj.lateMs ?? obj.late_ms ?? obj.late),
    txCount: nonNegIntOrNull(obj.txCount ?? obj.tx_count ?? obj.txs ?? obj.transactions ?? obj.seen),
    ran: nonNegIntOrNull(obj.ran),
    passed: nonNegIntOrNull(obj.passed),
    execUs: nonNegIntOrNull(obj.execUs ?? obj.exec_us),
    verifyMs: nonNegNum(obj.verifyMs ?? obj.verify_ms, 600_000),
    births: nonNegIntOrNull(obj.births) ?? 0,
    swaps: nonNegIntOrNull(obj.swaps) ?? 0,
    fundings: nonNegIntOrNull(obj.fundings) ?? 0,
    maskedCount: nonNegIntOrNull(obj.maskedCount ?? obj.masked_count ?? obj.masked) ?? 0,
    hash: rawHash === SYSTEM_PROGRAM ? null : rawHash,
    leader: isAddress(obj.leader) ? obj.leader : cleanText(obj.leader, 64),
    leaderName: cleanText(obj.leaderName ?? obj.leader_name, 40),
    shreds: nonNegIntOrNull(obj.shreds),
    signatures: nonNegIntOrNull(obj.signatures ?? obj.sigs),
  };
}

function summarizeBlock(block: ParsedBlock): string {
  const parts: string[] = [`Block #${count(block.slot)}`];
  if (block.txCount !== null) parts.push(`${count(block.txCount)} txs`);
  if (block.swaps > 0) parts.push(`${count(block.swaps)} swaps`);
  if (block.maskedCount > 0) parts.push(`${count(block.maskedCount)} spoofs`);
  if (block.verifyMs !== null) {
    parts.push(`${block.verifyMs >= 10 ? Math.round(block.verifyMs) : Number(block.verifyMs.toFixed(1))} ms`);
  } else if (block.execUs !== null && block.execUs > 0) {
    parts.push(`${(block.execUs / 1000).toFixed(1)} ms`);
  }
  return parts.join(" · ");
}

export type StreamTxStatus = "ok" | "failed" | "unknown";

interface ParsedTx {
  sig: string;
  slot: number | null;
  at: number | null;
  ok: boolean | null;
  status: StreamTxStatus;
  execVerified: boolean;
  kind: TxKind;
  signer: string | null;
  mint: string | null;
  symbol: string | null;
  sol: number | null;
  usd: number | null;
  origin: number;
  masked: number;
  maskKind: number;
  units: number | null;
  fee: number | null;
}

function resolveStreamTxStatus(obj: Raw): {
  ok: boolean | null;
  status: StreamTxStatus;
  execVerified: boolean;
} {
  if (
    obj.execVerified === false ||
    obj.exec_verified === false ||
    obj.bloodUnverified === true ||
    obj.unverified === true ||
    obj.status === "unknown" ||
    obj.status === "unverified" ||
    ("meta" in obj && obj.meta === null)
  ) {
    return { ok: null, status: "unknown", execVerified: false };
  }
  const hasErr = obj.err !== null && obj.err !== undefined && obj.err !== "";
  if (obj.execVerified === true || obj.exec_verified === true) {
    if (hasErr || obj.ok === false || obj.ok === 0) {
      return { ok: false, status: "failed", execVerified: true };
    }
    return { ok: true, status: "ok", execVerified: true };
  }
  if (hasErr || obj.ok === false || obj.ok === 0) {
    return { ok: false, status: "failed", execVerified: true };
  }
  if (obj.ok === true || obj.ok === 1) {
    return { ok: true, status: "ok", execVerified: true };
  }
  return { ok: null, status: "unknown", execVerified: false };
}

function parseTxEntry(entry: unknown): ParsedTx | null {
  if (Array.isArray(entry)) {
    // 15-element Blood SVM ExpTx tuple:
    // [sig, slot, at, ok, kind, signer, mint, symbol, sol, usd, origin, masked, maskKind, units?, fee?]
    const sig = cleanSig(entry[0]);
    if (!sig) return null;
    const okVal = entry[3];
    const ok = okVal === 1 || okVal === true ? true : okVal === 0 || okVal === false ? false : null;
    const status: StreamTxStatus = ok === true ? "ok" : ok === false ? "failed" : "unknown";
    return {
      sig,
      slot: positiveInt(entry[1]),
      at: toUnixMs(entry[2]),
      ok,
      status,
      execVerified: ok !== null,
      kind: coerceTxKind(entry[4]),
      signer: isNonSystemAddress(entry[5]) ? entry[5] : cleanText(entry[5], 64),
      mint: isNonSystemAddress(entry[6]) ? entry[6] : cleanText(entry[6], 64),
      symbol: cleanText(entry[7], 20),
      sol: nonNegNum(entry[8], 1e9),
      usd: nonNegNum(entry[9], MAX_AMOUNT),
      origin: toOriginCode(entry[10]),
      masked: toOriginCode(entry[11]),
      maskKind: toMaskKindCode(entry[12]),
      units: nonNegIntOrNull(entry[13]),
      fee: nonNegIntOrNull(entry[14]),
    };
  }

  if (!entry || typeof entry !== "object") return null;
  const obj = record(entry);
  const sig = cleanSig(obj.sig ?? obj.signature ?? obj.tx);
  if (!sig) return null;

  const rawSigner = obj.signer ?? obj.trader ?? obj.wallet;
  const signer = isNonSystemAddress(rawSigner) ? rawSigner : cleanText(rawSigner, 64);
  const mint = isNonSystemAddress(obj.mint) ? obj.mint : cleanText(obj.mint, 64);
  const resolved = resolveStreamTxStatus(obj);

  return {
    sig,
    slot: positiveInt(obj.slot),
    at: toUnixMs(obj.at ?? obj.blockTime),
    ok: resolved.ok,
    status: resolved.status,
    execVerified: resolved.execVerified,
    kind: coerceTxKind(obj.kind ?? obj.side, obj.buy),
    signer,
    mint,
    symbol: cleanText(obj.symbol, 20),
    sol: nonNegNum(obj.sol, 1e9),
    usd: nonNegNum(obj.usd, MAX_AMOUNT),
    origin: toOriginCode(obj.origin ?? obj.real),
    masked: toOriginCode(obj.masked ?? obj.decoy),
    maskKind: toMaskKindCode(obj.maskKind ?? obj.mask_kind),
    units: nonNegIntOrNull(obj.units ?? obj.cu),
    fee: nonNegIntOrNull(obj.fee),
  };
}

function summarizeSwap(tx: ParsedTx): string {
  const action =
    tx.kind === "buy"
      ? "BUY"
      : tx.kind === "sell"
        ? "SELL"
        : tx.kind === "create"
          ? "CREATE"
          : "SWAP";
  const asset = tx.symbol ? `$${tx.symbol}` : tx.mint ? short(tx.mint, 4) : "SOL";
  const parts: string[] = [`${action} ${asset}`];
  if (tx.sol !== null && tx.sol > 0) {
    parts.push(`${formatSol(tx.sol)} SOL`);
  } else if (tx.usd !== null && tx.usd > 0) {
    parts.push(`$${Math.round(tx.usd).toLocaleString("en-US")}`);
  }
  const desc = describeTradeOrigin(tx.origin, tx.masked, tx.maskKind);
  if (desc) {
    parts.push(`via ${desc.real.shortName}`);
  }
  return parts.join(" · ");
}

function summarizeSpoof(tx: ParsedTx): { summary: string; proof: string; realName: string; decoyName: string } {
  const desc = describeTradeOrigin(tx.origin, tx.masked, tx.maskKind);
  const realName = desc?.real.shortName ?? "Bot";
  const decoyName = desc?.masked?.shortName ?? "Decoy";
  const proof = desc?.proof ?? maskProofShort(tx.maskKind, decoyName);
  const asset = tx.symbol ? ` on $${tx.symbol}` : "";
  const size = tx.sol !== null && tx.sol > 0 ? ` · ${formatSol(tx.sol)} SOL` : "";
  return {
    summary: `Spoof caught: ${realName} masked as ${decoyName}${asset}${size}`,
    proof,
    realName,
    decoyName,
  };
}

interface ParsedFunding {
  wallet: string;
  funder: string;
  funderLabel: string | null;
  funderKind: FunderKind | null;
  sol: number;
  at: number | null;
  slot: number | null;
  sig: string | null;
}

function parseFundingEntry(entry: unknown): ParsedFunding | null {
  let wallet: unknown;
  let funder: unknown;
  let sol: number | null = null;
  let at: number | null = null;
  let slot: number | null = null;
  let sig: string | null = null;
  let rawLabel: string | null = null;
  let rawKind: FunderKind | null = null;

  if (Array.isArray(entry)) {
    // [wallet, funder, sol, at, slot?]
    wallet = entry[0];
    funder = entry[1];
    sol = nonNegNum(entry[2], 1e9);
    at = toUnixMs(entry[3]);
    slot = positiveInt(entry[4]);
  } else if (entry && typeof entry === "object") {
    const obj = record(entry);
    wallet = obj.wallet ?? obj.to;
    funder = obj.funder ?? obj.from;
    sol = nonNegNum(obj.sol ?? obj.fundedSol, 1e9);
    if (sol === null && typeof obj.lamports === "number" && Number.isFinite(obj.lamports) && obj.lamports >= 0) {
      sol = Math.round((obj.lamports / LAMPORTS_PER_SOL) * 1e9) / 1e9;
    }
    at = toUnixMs(obj.at ?? obj.fundedAt);
    slot = positiveInt(obj.slot);
    sig = cleanSig(obj.sig ?? obj.signature);
    rawLabel = cleanText(obj.funderLabel ?? obj.label, 40);
    rawKind = coerceFunderKind(obj.funderKind ?? obj.kind);
  }

  const walletStr = isAddress(wallet) ? wallet : cleanText(wallet, 64);
  const funderStr = isNonSystemAddress(funder) ? funder : cleanText(funder, 64);
  if (!walletStr || !funderStr || walletStr === funderStr || funderStr === SYSTEM_PROGRAM) return null;

  const known = KNOWN_FUNDERS.get(funderStr);
  return {
    wallet: walletStr,
    funder: funderStr,
    funderLabel: rawLabel ?? known?.label ?? null,
    funderKind: rawKind ?? known?.kind ?? "wallet",
    sol: sol ?? 0,
    at,
    slot,
    sig,
  };
}

/**
 * Extracts deduplicated delta `StreamEvent[]` from either Blood SVM `/market/rpc/stream`
 * or fallback `/market/explorer/overview` (+ `/live`) snapshots.
 *
 * Bounds `seenIds` cleanly at 1,000 entries and returns newest events filtered by `channels`.
 */
export function extractStreamEvents(
  snapshot: unknown,
  seenIds: Set<string>,
  channels: Set<StreamChannel>,
): StreamEvent[] {
  if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) return [];
  const snap = record(snapshot);
  const snapAt = toUnixMs(snap.at) ?? Date.now();
  const snapSlot = extractSnapshotSlot(snap);
  const solPrice = nonNegNum(snap.sol ?? snap.solPrice, 1e6);
  const events: StreamEvent[] = [];

  // 1. Blocks
  if (channels.has("blocks")) {
    const rawBlocks = Array.isArray(snap.blocks)
      ? snap.blocks
      : Array.isArray(snap.past)
        ? snap.past
        : [];
    for (const rawBlock of rawBlocks) {
      const parsed = parseBlockEntry(rawBlock);
      if (!parsed) continue;
      const id = `blk-${parsed.slot}`;
      if (!markSeen(seenIds, id)) continue;
      events.push({
        id,
        channel: "blocks",
        slot: parsed.slot,
        at: parsed.at ?? snapAt,
        source: "sse",
        summary: summarizeBlock(parsed),
        payload: {
          slot: parsed.slot,
          parent: parsed.parent,
          lateMs: parsed.lateMs,
          txCount: parsed.txCount,
          ran: parsed.ran,
          passed: parsed.passed,
          execUs: parsed.execUs,
          verifyMs: parsed.verifyMs,
          births: parsed.births,
          swaps: parsed.swaps,
          fundings: parsed.fundings,
          maskedCount: parsed.maskedCount,
          hash: parsed.hash,
          leader: parsed.leader,
          leaderName: parsed.leaderName,
          shreds: parsed.shreds,
          signatures: parsed.signatures,
        },
      });
    }
  }

  // 2. Explicit terminal spoofs (`/market/rpc/stream`)
  const pushSpoof = (tx: ParsedTx) => {
    if (!channels.has("spoofs")) return;
    const id = `spoof-${tx.sig}`;
    if (!markSeen(seenIds, id)) return;
    const info = summarizeSpoof(tx);
    events.push({
      id,
      channel: "spoofs",
      slot: tx.slot ?? snapSlot,
      at: tx.at ?? snapAt,
      source: "sse",
      summary: info.summary,
      payload: {
        sig: tx.sig,
        slot: tx.slot ?? snapSlot,
        ok: tx.ok,
        status: tx.status,
        execVerified: tx.execVerified,
        kind: tx.kind,
        signer: tx.signer,
        mint: tx.mint,
        symbol: tx.symbol,
        sol: tx.sol,
        usd: tx.usd,
        origin: tx.origin,
        masked: tx.masked,
        maskKind: tx.maskKind,
        realTerminal: info.realName,
        decoyTerminal: info.decoyName,
        proof: info.proof,
      },
    });
  };

  for (const rawSpoof of list(snap.spoofs)) {
    const parsed = parseTxEntry(rawSpoof);
    if (parsed) pushSpoof(parsed);
  }

  // 3. Swaps (from `/market/rpc/stream` `swaps` or fallback `/market/explorer/overview` `txs`)
  const pushSwap = (tx: ParsedTx) => {
    if (channels.has("swaps")) {
      const id = `tx-${tx.sig}`;
      if (markSeen(seenIds, id)) {
        const desc = describeTradeOrigin(tx.origin, tx.masked, tx.maskKind);
        events.push({
          id,
          channel: "swaps",
          slot: tx.slot ?? snapSlot,
          at: tx.at ?? snapAt,
          source: "sse",
          summary: summarizeSwap(tx),
          payload: {
            sig: tx.sig,
            slot: tx.slot ?? snapSlot,
            ok: tx.ok,
            status: tx.status,
            execVerified: tx.execVerified,
            kind: tx.kind,
            signer: tx.signer,
            mint: tx.mint,
            symbol: tx.symbol,
            sol: tx.sol,
            usd: tx.usd,
            origin: tx.origin,
            masked: tx.masked,
            maskKind: tx.maskKind,
            terminal: desc?.real.shortName ?? null,
            units: tx.units,
            fee: tx.fee,
          },
        });
      }
    }
    // Also surface caught terminal spoofs when present on swaps or overview `txs`.
    if (tx.masked > 0 && tx.masked !== tx.origin) {
      pushSpoof(tx);
    }
  };

  for (const rawSwap of list(snap.swaps)) {
    const parsed = parseTxEntry(rawSwap);
    if (parsed) pushSwap(parsed);
  }

  for (const rawTx of list(snap.txs)) {
    const parsed = parseTxEntry(rawTx);
    if (!parsed) continue;
    if (parsed.kind === "buy" || parsed.kind === "sell" || parsed.kind === "create") {
      pushSwap(parsed);
    } else if (parsed.masked > 0 && parsed.masked !== parsed.origin) {
      pushSpoof(parsed);
    }
  }

  // 4. SOL Fundings
  if (channels.has("fundings")) {
    for (const rawFunding of list(snap.fundings)) {
      const parsed = parseFundingEntry(rawFunding);
      if (!parsed) continue;
      const id = parsed.sig
        ? `fund-${parsed.sig}`
        : `fund-${parsed.slot ?? parsed.at ?? 0}-${parsed.wallet}-${parsed.funder}`;
      if (!markSeen(seenIds, id)) continue;
      const fromName = parsed.funderLabel ?? short(parsed.funder, 4);
      const toName = short(parsed.wallet, 4);
      events.push({
        id,
        channel: "fundings",
        slot: parsed.slot ?? snapSlot,
        at: parsed.at ?? snapAt,
        source: "sse",
        summary: `${fromName} funded ${toName} · ${formatSol(parsed.sol)} SOL`,
        payload: {
          wallet: parsed.wallet,
          funder: parsed.funder,
          funderLabel: parsed.funderLabel,
          funderKind: parsed.funderKind,
          sol: parsed.sol,
          slot: parsed.slot,
          sig: parsed.sig,
        },
      });
    }
  }

  // 5. Priority fees
  if (channels.has("fees")) {
    const fees = extractStreamFees(snap.fees);
    const feeSlot = positiveInt(record(snap.fees).slot) ?? snapSlot;
    if (fees && feeSlot > 0) {
      const id = `fee-${feeSlot}`;
      if (markSeen(seenIds, id)) {
        events.push({
          id,
          channel: "fees",
          slot: feeSlot,
          at: snapAt,
          source: "sse",
          summary: `Priority fees · std ${formatCompactFee(fees.standard)} · fast ${formatCompactFee(fees.fast)} · ultra ${formatCompactFee(fees.ultra)} µL/CU`,
          payload: {
            ...fees,
            slot: feeSlot,
            sol: solPrice,
          },
        });
      }
    }
  }

  return events.sort((a, b) => b.slot - a.slot || b.at - a.at);
}

/** Builds a Solana-compatible JSON-RPC 2.0 WebSocket subscription request string. */
export function buildWsSubscribe(
  id: number,
  method: WsSubscribeMethod,
  params?: unknown[],
): string {
  const payload: Record<string, unknown> = {
    jsonrpc: "2.0",
    id,
    method,
  };
  if (Array.isArray(params) && params.length > 0) {
    payload.params = params;
  }
  return JSON.stringify(payload);
}

/**
 * Parses an incoming Blood Node WebSocket JSON-RPC message into a `StreamEvent`,
 * a subscription acknowledgement `{ ackId, subscriptionId }`, a `{ error }` report, or `null`.
 */
export function parseWsNotification(raw: string): WsParsedMessage {
  if (typeof raw !== "string" || raw.trim().length === 0) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const msg = parsed as Raw;

  // JSON-RPC error response
  if (msg.error !== undefined && msg.error !== null) {
    if (typeof msg.error === "string") {
      return { error: plain(msg.error, 200) || "WebSocket RPC error" };
    }
    const errObj = record(msg.error);
    const text = cleanText(errObj.message, 200) ?? "WebSocket RPC error";
    return { error: text };
  }

  // Subscription acknowledgement: { jsonrpc: "2.0", id: 1, result: 42 }
  if (
    typeof msg.id === "number" &&
    Number.isFinite(msg.id) &&
    typeof msg.result === "number" &&
    Number.isFinite(msg.result)
  ) {
    return { ackId: Math.floor(msg.id), subscriptionId: Math.floor(msg.result) };
  }

  if (typeof msg.method !== "string") return null;
  const params = record(msg.params);
  const subscription = nonNegIntOrNull(params.subscription);
  const result = record(params.result);

  if (msg.method === "slotNotification") {
    const slot = positiveInt(result.slot);
    if (slot === null) return null;
    const parent = positiveInt(result.parent);
    const root = positiveInt(result.root);
    const at = toUnixMs(result.at) ?? Date.now();
    const details: string[] = [];
    if (parent !== null) details.push(`parent #${count(parent)}`);
    if (root !== null) details.push(`root #${count(root)}`);
    return {
      id: `ws-slot-${slot}`,
      channel: "slot",
      slot,
      at,
      source: "ws",
      summary: details.length > 0 ? `Slot #${count(slot)} · ${details.join(" · ")}` : `Slot #${count(slot)}`,
      payload: {
        kind: "slot",
        slot,
        parent,
        root,
        subscription,
      },
    };
  }

  if (msg.method === "blockNotification") {
    const context = record(result.context);
    const value = record(result.value);
    const block = record(value.block);
    const slot = positiveInt(context.slot ?? value.slot ?? result.slot);
    if (slot === null) return null;
    const parent = positiveInt(
      result.parent ?? result.parentSlot ?? block.parentSlot ?? block.parent,
    );
    const leader = isAddress(result.leader)
      ? result.leader
      : cleanText(result.leader ?? block.leader, 64);
    const blockTxs = Array.isArray(block.transactions) ? block.transactions : null;
    const txs = nonNegIntOrNull(
      result.txs ?? result.txCount ?? value.txCount ?? (blockTxs !== null ? blockTxs.length : null),
    );
    const shreds = nonNegIntOrNull(result.shreds ?? value.shreds);
    const sigs = nonNegIntOrNull(
      result.sigs ?? result.signatures ?? (blockTxs !== null ? blockTxs.length : null),
    );
    const verifyMs = nonNegNum(result.verifyMs ?? result.verify_ms, 600_000);
    const rawHash = cleanText(
      result.hash ?? result.blockhash ?? block.blockhash ?? block.hash,
      64,
    );
    const hash = rawHash === SYSTEM_PROGRAM ? null : rawHash;
    const at = toUnixMs(result.at ?? block.blockTime ?? value.blockTime) ?? Date.now();

    const parts: string[] = [`Block #${count(slot)}`];
    if (txs !== null) parts.push(`${count(txs)} txs`);
    if (shreds !== null) parts.push(`${count(shreds)} shreds`);
    if (verifyMs !== null) {
      parts.push(`${verifyMs >= 10 ? Math.round(verifyMs) : Number(verifyMs.toFixed(1))} ms`);
    }

    return {
      id: `ws-blk-${slot}`,
      channel: "blocks",
      slot,
      at,
      source: "ws",
      summary: parts.join(" · "),
      payload: {
        kind: "block",
        slot,
        parent,
        leader,
        txs,
        txCount: txs,
        shreds,
        sigs,
        signatures: sigs,
        verifyMs,
        hash,
        subscription,
      },
    };
  }

  if (msg.method === "signatureNotification") {
    const context = record(result.context);
    const value = record(result.value);
    const slot = positiveInt(context.slot ?? result.slot);
    if (slot === null) return null;
    const unverified =
      value.execVerified === false ||
      value.exec_verified === false ||
      value.bloodUnverified === true ||
      value.unverified === true ||
      !("err" in value) ||
      value.err === undefined;
    const rawErr = unverified ? null : value.err;
    const ok: boolean | null = unverified ? null : rawErr === null;
    const status: StreamTxStatus = ok === true ? "ok" : ok === false ? "failed" : "unknown";
    const errText =
      ok === false
        ? typeof rawErr === "string"
          ? plain(rawErr, 180)
          : plain(JSON.stringify(rawErr), 180)
        : null;
    const sig = cleanSig(result.signature ?? result.sig ?? params.signature);
    const at = toUnixMs(result.at) ?? Date.now();
    const label = sig ? `Signature ${short(sig, 4)}` : "Signature";

    return {
      id: sig ? `ws-sig-${sig}` : `ws-sig-${subscription ?? 0}-${slot}`,
      channel: "slot",
      slot,
      at,
      source: "ws",
      summary:
        ok === true
          ? `${label} confirmed at slot #${count(slot)}`
          : ok === false
            ? `${label} failed at slot #${count(slot)}${errText ? `: ${errText}` : ""}`
            : `${label} observed at slot #${count(slot)} (unverified)`,
      payload: {
        kind: "signature",
        slot,
        ok,
        status,
        execVerified: !unverified,
        err: ok === false ? rawErr : null,
        errText,
        subscription,
        signature: sig,
      },
    };
  }

  return null;
}

/** Formats one Server-Sent Events (SSE) frame cleanly with header newline sanitization. */
export function formatSseFrame(event: string, data: unknown, id?: string): string {
  const safeId = typeof id === "string" ? id.replace(/[\r\n]+/g, "").trim() : "";
  const safeEvent = event.replace(/[\r\n]+/g, "").trim();
  const serialized = typeof data === "string" ? data : JSON.stringify(data);
  const lines = serialized.split(/\r?\n/);

  let out = "";
  if (safeId.length > 0) out += `id: ${safeId}\n`;
  if (safeEvent.length > 0) out += `event: ${safeEvent}\n`;
  for (const line of lines) {
    out += `data: ${line}\n`;
  }
  out += "\n";
  return out;
}
