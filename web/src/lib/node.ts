import "server-only";
import type { Live as FeedLive } from "./feed-types";
import { lastGood } from "./last-good";
import { twice } from "./patience";

// The node's feed, read by this site's server so that browsers never talk to the node itself.

export interface ProphetStats {
  epoch: number;
  turns: number;
  strict: boolean;
  updates: number;
  hits: number;
  misses: number;
  strict_rejects: number;
  fallback_hunts: number;
  prewarmed: number;
  prewarm_hits: number;
  forward_fanouts: number;
  upcoming_warm: number;
  last_ms: number;
}

export type Live = FeedLive & {
  prophet?: ProphetStats;
};

export interface BschHeader {
  version: 1;
  strict: boolean;
  flags: number;
  epoch: number;
  count: number;
}

export interface ScheduleUpcomingTurn {
  turn: number;
  slot: number;
  leader: string;
  stake: number;
}

export interface NormalizedScheduleResponse {
  ok: boolean;
  source: "blood-state+blood-node" | "blood-state" | "blood-node" | "unavailable";
  epoch: number;
  strict: boolean;
  accuracyBps: number | null;
  verifiedTurns: number;
  matchedTurns: number;
  mismatchedTurns: number;
  totalStakeSol: number;
  activeValidators: number;
  nodeTurns: number;
  nodeHits: number;
  nodeMisses: number;
  strictRejects: number;
  upcoming: ScheduleUpcomingTurn[];
}

export const BSCH_HEADER_LEN = 16;
export const BSCH_RECORD_LEN = 48;
export const BSCH_VERSION = 1;
export const BSCH_SCHEDULE_MAX = 256;
export const BSCH_POST_MAX = 65_536;

const PROPHET_KEYS = [
  "epoch",
  "turns",
  "strict",
  "updates",
  "hits",
  "misses",
  "strict_rejects",
  "fallback_hunts",
  "prewarmed",
  "prewarm_hits",
  "forward_fanouts",
  "upcoming_warm",
  "last_ms",
] as const;

function asPlainObject(raw: unknown): Record<string, unknown> | null {
  return typeof raw === "object" && raw !== null && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : null;
}

function nonNegInt(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    return Math.floor(value);
  }
  return 0;
}

function nonNegFloat(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    return value;
  }
  return null;
}

/**
 * Validates and normalizes `blood-node` `/live` `prophet` telemetry.
 * Returns `null` cleanly for older nodes without `prophet` or non-object payloads,
 * while coercing malformed individual fields to safe finite non-negative integers and boolean `strict`.
 */
export function parseProphetStats(raw: unknown): ProphetStats | null {
  const rec = asPlainObject(raw);
  if (!rec) return null;
  let hasKnownKey = false;
  for (const key of PROPHET_KEYS) {
    if (Object.prototype.hasOwnProperty.call(rec, key)) {
      hasKnownKey = true;
      break;
    }
  }
  if (!hasKnownKey) return null;
  return {
    epoch: nonNegInt(rec.epoch),
    turns: nonNegInt(rec.turns),
    strict: rec.strict === true,
    updates: nonNegInt(rec.updates),
    hits: nonNegInt(rec.hits),
    misses: nonNegInt(rec.misses),
    strict_rejects: nonNegInt(rec.strict_rejects),
    fallback_hunts: nonNegInt(rec.fallback_hunts),
    prewarmed: nonNegInt(rec.prewarmed),
    prewarm_hits: nonNegInt(rec.prewarm_hits),
    forward_fanouts: nonNegInt(rec.forward_fanouts),
    upcoming_warm: nonNegInt(rec.upcoming_warm),
    last_ms: nonNegInt(rec.last_ms),
  };
}

/**
 * Validates and parses a `BSCH` v1 binary schedule frame header (16B header + `count * 48B` body):
 *   [0..4]   magic ("BSCH")
 *   [4]      version (1u8)
 *   [5]      flags (u8, bit 0 = strict)
 *   [6..14]  epoch (u64 LE)
 *   [14..16] count (u16 LE, 1..=256)
 * Matches `node/schedule.blood` (`Schedule.apply_bsch`) and `state/pkg/leaders/schedule.blood` byte-for-byte.
 */
export function parseBschHeader(bytes: Uint8Array): BschHeader | null {
  if (!(bytes instanceof Uint8Array)) return null;
  if (bytes.byteLength < BSCH_HEADER_LEN || bytes.byteLength > BSCH_POST_MAX) return null;
  if (
    bytes[0] !== 0x42 ||
    bytes[1] !== 0x53 ||
    bytes[2] !== 0x43 ||
    bytes[3] !== 0x48
  ) {
    return null;
  }
  if (bytes[4] !== BSCH_VERSION) return null;
  const flags = bytes[5];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const epochBig = view.getBigUint64(6, true);
  if (epochBig > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  const count = view.getUint16(14, true);
  if (count === 0 || count > BSCH_SCHEDULE_MAX) return null;
  if (bytes.byteLength !== BSCH_HEADER_LEN + count * BSCH_RECORD_LEN) return null;
  return {
    version: 1,
    strict: (flags & 1) === 1,
    flags,
    epoch: Number(epochBig),
    count,
  };
}

function parseUpcomingList(raw: unknown): ScheduleUpcomingTurn[] {
  if (!Array.isArray(raw)) return [];
  const out: ScheduleUpcomingTurn[] = [];
  for (const item of raw) {
    if (out.length >= 16) break;
    const rec = asPlainObject(item);
    if (!rec) continue;
    const turn = nonNegInt(rec.turn);
    const leaderRaw = rec.leader ?? rec.pubkey ?? rec.identity;
    if (turn === 0 || typeof leaderRaw !== "string" || leaderRaw.trim().length === 0) continue;
    const slot = nonNegInt(rec.slot) || turn * 4;
    const stake = nonNegInt(rec.stake ?? rec.stakeLamports ?? rec.stake_lamports);
    out.push({
      turn,
      slot,
      leader: leaderRaw.trim(),
      stake,
    });
  }
  return out;
}

/** Merges `blood-state /state/schedule` and `blood-node /schedule` payloads into the public `/api/schedule` contract. */
export function normalizeSchedulePayload(
  stateRaw: unknown,
  nodeRaw: unknown,
): NormalizedScheduleResponse {
  const stateObj = asPlainObject(stateRaw);
  const nodeObj = asPlainObject(nodeRaw);
  const hasState = stateObj !== null;
  const hasNode = nodeObj !== null;

  const source: NormalizedScheduleResponse["source"] =
    hasState && hasNode
      ? "blood-state+blood-node"
      : hasState
        ? "blood-state"
        : hasNode
          ? "blood-node"
          : "unavailable";

  const stateEpoch = stateObj ? nonNegInt(stateObj.epoch) : 0;
  const nodeEpoch = nodeObj ? nonNegInt(nodeObj.epoch) : 0;
  const epoch = stateEpoch > 0 ? stateEpoch : nodeEpoch;

  const strict =
    typeof nodeObj?.strict === "boolean"
      ? nodeObj.strict
      : typeof stateObj?.strict === "boolean"
        ? stateObj.strict
        : false;

  const matchedTurns = stateObj
    ? nonNegInt(stateObj.matchedTurns ?? stateObj.matched_turns)
    : 0;
  const mismatchedTurns = stateObj
    ? nonNegInt(stateObj.mismatchedTurns ?? stateObj.mismatched_turns)
    : 0;
  const rawVerified = stateObj
    ? nonNegInt(stateObj.verifiedTurns ?? stateObj.verified_turns)
    : 0;
  const verifiedTurns = rawVerified > 0 ? rawVerified : matchedTurns + mismatchedTurns;

  const rawAccuracy = stateObj
    ? nonNegFloat(stateObj.accuracyBps ?? stateObj.accuracy_bps)
    : null;
  const accuracyBps =
    rawAccuracy !== null
      ? Math.min(10_000, Math.round(rawAccuracy))
      : verifiedTurns > 0
        ? Math.min(10_000, Math.round((matchedTurns * 10_000) / verifiedTurns))
        : null;

  const rawStakeSol = stateObj
    ? nonNegFloat(stateObj.totalStakeSol ?? stateObj.total_stake_sol)
    : null;
  const rawStakeLamports = stateObj
    ? nonNegFloat(stateObj.totalStakeLamports ?? stateObj.total_stake_lamports)
    : null;
  const totalStakeSol =
    rawStakeSol !== null
      ? Math.round(rawStakeSol * 100) / 100
      : rawStakeLamports !== null
        ? Math.round((rawStakeLamports / 1e9) * 100) / 100
        : 0;

  const activeValidators = stateObj
    ? nonNegInt(stateObj.activeValidators ?? stateObj.active_validators ?? stateObj.validators)
    : 0;

  const nodeTurns = nodeObj ? nonNegInt(nodeObj.turns) : 0;
  const nodeHits = nodeObj ? nonNegInt(nodeObj.hits) : 0;
  const nodeMisses = nodeObj ? nonNegInt(nodeObj.misses) : 0;
  const strictRejects = nodeObj
    ? nonNegInt(nodeObj.strict_rejects ?? nodeObj.strictRejects)
    : 0;

  const nodeUpcoming = nodeObj ? parseUpcomingList(nodeObj.upcoming) : [];
  const stateUpcoming = stateObj ? parseUpcomingList(stateObj.upcoming) : [];
  const upcoming = nodeUpcoming.length > 0 ? nodeUpcoming : stateUpcoming;

  return {
    ok: hasState || hasNode,
    source,
    epoch,
    strict,
    accuracyBps,
    verifiedTurns,
    matchedTurns,
    mismatchedTurns,
    totalStakeSol,
    activeValidators,
    nodeTurns,
    nodeHits,
    nodeMisses,
    strictRejects,
    upcoming,
  };
}

const NODE_URL = (process.env.NODE_URL ?? "http://127.0.0.1:4790").trim().replace(/\/+$/, "");
const STATE_URL = (process.env.STATE_URL ?? "").trim().replace(/\/+$/, "") || NODE_URL;
const SEND_KEY = (process.env.SEND_KEY ?? "").trim();
/** Tells our own servers that this site is asking. Without it all of its visitors together count as one caller. It goes to the
 *  two addresses above and to nobody else, so whoever sends it must not follow a redirect. */
const OURS: Record<string, string> = SEND_KEY ? { "x-send-key": SEND_KEY } : {};

/** The last good answer of each page, served while the node restarts. */
const last = new Map<string, string>();
/** The last question for each page and how long its answer counts as new. An address with a question mark in it gets past the
 *  CDN, but no further than this. */
const asked = new Map<string, { at: number; answer: Promise<string | null> }>();
const marketAsked = new Map<string, { at: number; until: number; answer: Promise<string | null | undefined> }>();
const stateAsked = new Map<string, { until: number; answer: Promise<string | null> }>();
const MARKET_CACHE_MOST = 1_000;
const STATE_CACHE_MOST = 1_000;

/** Reads a page. If it does not come within a moment, it is asked for once more, and undefined means that nobody answers. */
const page = (url: string, timeoutMs: number) =>
  twice(async (ms) => {
    const response = await fetch(url, { headers: OURS, cache: "no-store", redirect: "error", signal: AbortSignal.timeout(ms) });
    return response.status >= 500 ? undefined : { ok: response.ok, status: response.status, text: response.ok ? await response.text() : "" };
  }, timeoutMs, Math.max(500, timeoutMs / 5));

const ask = (path: string) => page(NODE_URL + path, 3_000);

async function look(path: string): Promise<string | null> {
  const answer = await ask(path);
  if (answer?.ok) last.set(path, answer.text);
  // Without one the last good answer stands in.
  return last.get(path) ?? null;
}

/** A page of the node, asked for at most once in `seconds`. */
export function readNode(
  path: "/live" | "/nodes" | "/coins" | "/schedule",
  seconds: number,
): Promise<string | null> {
  const now = Date.now();
  const before = asked.get(path);
  if (before && now - before.at < seconds * 1000) return before.answer;
  const answer = look(path);
  asked.set(path, { at: now, answer });
  return answer;
}

/** Reads an uncached page directly from `blood-node` with a bounded timeout; returns `null` if offline or restarting. */
export async function readNodeDirect(path: string, timeoutMs = 2_500): Promise<string | null> {
  try {
    const response = await fetch(NODE_URL + path, {
      headers: OURS,
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
    return response.ok ? await response.text() : null;
  } catch {
    return null;
  }
}

/** The page of a single coin: null if the node does not follow it, undefined if it cannot be reached. */
export async function readCoin(mint: string): Promise<string | null | undefined> {
  const answer = await ask(`/coin/${mint}`);
  return answer?.status === 404 ? null : answer?.ok ? answer.text : undefined;
}

/** A page from the node's own price engine (`/market/...`), deduplicated across callers for `seconds`.
 *  Returns the JSON text on 200, null on 404, or undefined if unreachable / 503. */
export function readMarket(path: string, seconds: number): Promise<string | null | undefined> {
  const now = Date.now();
  const before = marketAsked.get(path);
  // One page is asked for by several, and not all of them are content with an old answer.
  if (before && before.until > now && now - before.at < seconds * 1000) return before.answer;
  if (marketAsked.size >= MARKET_CACHE_MOST) {
    for (const [key, value] of marketAsked) if (value.until <= now || marketAsked.size >= MARKET_CACHE_MOST) marketAsked.delete(key);
  }
  const answer = ask(path).then((said) => (said?.status === 404 ? null : said?.ok ? said.text : undefined));
  marketAsked.set(path, { at: now, until: now + seconds * 1000, answer });
  answer.then((value) => {
    if (value === undefined && marketAsked.get(path)?.answer === answer) {
      marketAsked.delete(path);
    }
  });
  return answer;
}

/** The engine starts again within this time, and until then its pages stand as they were. */
export const RESTART_SECONDS = 600;
const pages = lastGood<string | null>((text) => text !== null, RESTART_SECONDS * 1000);

/** The same as `readMarket` for a page that people look at: while the engine is away its last good answer stands in, and `old` says so. */
export async function readMarketPage(path: string, seconds: number): Promise<{ text: string | null | undefined; old: boolean }> {
  let old = false;
  const read = async () => {
    const text = await readMarket(path, seconds);
    old = text === undefined;
    if (text === undefined) throw new Error("The engine is away");
    return text;
  };
  return { text: await pages(path, read).catch(() => undefined), old };
}

/** Direct uncached POST to the node's `/market/...` RPC endpoints (batch accounts, statuses, simulate, seed).
 *  Attaches `x-send-key` when `SEND_KEY` is configured and returns the response text on 2xx, or `null` on failure. */
export async function postMarket(
  path: string,
  body: string | Uint8Array,
  timeoutMs = 3_000,
): Promise<string | null> {
  try {
    const headers = { "content-type": typeof body === "string" ? "text/plain; charset=utf-8" : "application/octet-stream", ...OURS };
    const payload: BodyInit = typeof body === "string" ? body : new Uint8Array(body);
    const response = await fetch(NODE_URL + path, {
      method: "POST",
      headers,
      body: payload,
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
    return response.ok ? await response.text() : null;
  } catch {
    return null;
  }
}

/** Reads a Level 3 Blood State NVMe endpoint (`/state/...`), deduplicated across callers for `seconds` when > 0.
 *  Silently returns `null` when `blood-state` is offline or restarting so `/api/rpc` never fails. */
export function readState(path: string, seconds = 0, timeoutMs = 2_500): Promise<string | null> {
  const read = async () => {
    const answer = await page(STATE_URL + path, timeoutMs);
    return answer?.ok ? answer.text : null;
  };

  if (seconds <= 0) return read();

  const now = Date.now();
  const before = stateAsked.get(path);
  if (before && before.until > now) return before.answer;
  if (stateAsked.size >= STATE_CACHE_MOST) {
    for (const [key, value] of stateAsked) {
      if (value.until <= now || stateAsked.size >= STATE_CACHE_MOST) stateAsked.delete(key);
    }
  }
  const answer = read();
  stateAsked.set(path, { until: now + seconds * 1000, answer });
  answer.then((value) => {
    if (value === null && stateAsked.get(path)?.answer === answer) {
      stateAsked.delete(path);
    }
  });
  return answer;
}

/** Direct uncached POST to Level 3 Blood State NVMe (`/state/accounts`, `/state/statuses`, `/state/seed`).
 *  Attaches `x-send-key` when `SEND_KEY` is configured and returns `null` silently on any error or restart. */
export async function postState(
  path: string,
  body: string | Uint8Array,
  timeoutMs = 2_500,
): Promise<string | null> {
  try {
    const contentType =
      typeof body === "string"
        ? body.trimStart().startsWith("{")
          ? "application/json; charset=utf-8"
          : "text/plain; charset=utf-8"
        : "application/octet-stream";
    const headers = { "content-type": contentType, ...OURS };
    const payload: BodyInit = typeof body === "string" ? body : new Uint8Array(body);
    const response = await fetch(STATE_URL + path, {
      method: "POST",
      headers,
      body: payload,
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
    return response.ok ? await response.text() : null;
  } catch {
    return null;
  }
}

/** Answers a browser. `seconds` is how long the CDN may hand the same answer to everybody. */
export async function passOn(path: "/live" | "/nodes", seconds: number): Promise<Response> {
  const body = await readNode(path, seconds);
  return new Response(body ?? "null", {
    status: body ? 200 : 503,
    headers: {
      "content-type": "application/json",
      "cache-control": body ? `public, max-age=0, s-maxage=${seconds}, stale-while-revalidate=${seconds * 10}` : "no-store",
    },
  });
}
