"use client";

import NumberFlow from "@number-flow/react";
import { DownloadSimple } from "@phosphor-icons/react";
import { useEffect, useRef, useState } from "react";
import { Drips } from "@/components/race/Drips";
import { Lanes } from "@/components/race/Lanes";
import { Figures } from "@/components/Figures";
import { Fold } from "@/components/Fold";
import { Panorama } from "@/components/Panorama";
import { atNode } from "@/lib/door";
import { count } from "@/lib/format";
import { racePicture } from "@/lib/race-picture";
import { Regatta } from "@/lib/regatta";

// --- PURE_TESTABLE_BEGIN ---

export const BLOOD_WS_ENDPOINT =
  (typeof process !== "undefined" && process.env.NEXT_PUBLIC_WS_URL?.trim()) ||
  "wss://rpc.bloodclient.app/ws";

export type RaceCompetitorPreset = "publicnode" | "solana" | "custom";
export type RaceSide = "blood" | "competitor";
export type BloodArrivalChannel = "logs" | "spec" | "block";

export const RACE_COMPETITOR_PRESETS = {
  publicnode: {
    label: "PublicNode WSS",
    shortLabel: "PublicNode",
    url: "wss://solana-rpc.publicnode.com",
  },
  solana: {
    label: "Solana Mainnet WSS",
    shortLabel: "Solana Mainnet",
    url: "wss://api.mainnet-beta.solana.com",
  },
} as const;

/** Raydium's AMM: enough of its transactions for a race, and so few that neither stream is held up by its size. */
export const RACE_PROGRAM = "675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8";

export interface RaceMatch {
  signature: string;
  slot: number | null;
  bloodArrivedMs: number;
  competitorArrivedMs: number;
  /** Positive means Blood arrived earlier (`competitorArrivedMs - bloodArrivedMs`). */
  deltaMs: number;
  winner: "blood" | "competitor" | "tie";
  bloodChannel: BloodArrivalChannel;
  matchedAt: number;
}

export interface RaceStats {
  matchedCount: number;
  medianLeadMs: number | null;
  p95LeadMs: number | null;
  p5LeadMs: number | null;
  meanLeadMs: number | null;
  bloodWins: number;
  competitorWins: number;
  ties: number;
  bloodWinRatePct: number | null;
}

export interface ExtractedTxArrival {
  signature: string;
  slot: number | null;
  channel: BloodArrivalChannel;
  failed: boolean;
}

const MAX_WSS_URL_LEN = 260;
const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const SIG_RE = /^[1-9A-HJ-NP-Za-km-z]{32,128}$/;

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function asPlainObj(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function isDisallowedIpv4(host: string): boolean {
  const match = IPV4_RE.exec(host);
  if (!match) return false;
  const octets = [
    Number(match[1]),
    Number(match[2]),
    Number(match[3]),
    Number(match[4]),
  ];
  if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = octets;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a >= 224) return true;
  return false;
}

/**
 * Strips paths, query parameters, embedded tokens, and inline API keys so only a safe
 * bare hostname ever appears on the page.
 */
export function redactCompetitorHost(raw: string): string {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed) return "Custom WSS";

  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    try {
      return new URL(trimmed).hostname || "Custom WSS";
    } catch {
      return "Custom WSS";
    }
  }

  if (/^[a-z0-9.-]+\.[a-z]{2,}(?::\d+)?[/?#]/i.test(trimmed)) {
    try {
      return new URL(`wss://${trimmed}`).hostname || "Custom WSS";
    } catch {
      return "Custom WSS";
    }
  }

  const cleaned = trimmed
    .replace(/(?:https?|wss?):\/\/[^\s"'<>)]+/gi, (match) => {
      try {
        return new URL(match).hostname;
      } catch {
        return "Custom WSS";
      }
    })
    .replace(/(api[-_]?key|auth|token|secret|key|password)\s*[:=]\s*[^\s&"'<>)]+/gi, "")
    .replace(/\?[^\s"'<>)]+/g, "")
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  return cleaned || "Custom WSS";
}

/**
 * Validates a user-supplied custom WebSocket URL for the browser-direct competitor rail.
 * Enforces `wss://` TLS, blocks loopback/private/link-local hosts, and rejects embedded credentials.
 */
export function validateCustomWssUrl(
  raw: string,
): { ok: true; url: string } | { ok: false; reason: string } {
  if (typeof raw !== "string") {
    return { ok: false, reason: "Enter a WSS endpoint URL." };
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { ok: false, reason: "Enter a WSS endpoint URL." };
  }
  if (trimmed.length > MAX_WSS_URL_LEN) {
    return {
      ok: false,
      reason: `WSS URL must be ${MAX_WSS_URL_LEN} characters or fewer.`,
    };
  }
  if (/[\u0000-\u001f\u007f\s]/.test(trimmed)) {
    return { ok: false, reason: "WSS URL must not contain whitespace or control characters." };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: "Enter a valid wss:// URL." };
  }

  if (parsed.protocol !== "wss:") {
    return { ok: false, reason: "Only secure wss:// WebSocket URLs are allowed." };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, reason: "URLs with embedded credentials are not allowed." };
  }

  const rawHost = parsed.hostname.toLowerCase();
  if (rawHost.startsWith("[") || rawHost.endsWith("]") || rawHost.includes(":")) {
    return { ok: false, reason: "IPv6 literal hosts are not allowed." };
  }

  const host = rawHost.replace(/\.+$/, "");
  if (!host) {
    return { ok: false, reason: "WSS URL must include a valid hostname." };
  }
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "local" ||
    host.endsWith(".local")
  ) {
    return { ok: false, reason: "Localhost and .local hosts are not allowed." };
  }
  if (isDisallowedIpv4(host)) {
    return {
      ok: false,
      reason: "Private, loopback, and link-local IP addresses are not allowed.",
    };
  }

  return { ok: true, url: parsed.href };
}

const CHANNELS: Readonly<Record<string, BloodArrivalChannel>> = {
  logsNotification: "logs",
  bloodSpecNotification: "spec",
  specNotification: "spec",
  blockNotification: "block",
};

function asList(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/**
 * Every transaction that a frame of either rail names: the one of a `logsNotification`, or all of a
 * `blockNotification` and of the part of a block in a `bloodSpecNotification`.
 */
export function extractWsTxArrivals(rawMessage: string): ExtractedTxArrival[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawMessage);
  } catch {
    return [];
  }

  const msg = asPlainObj(parsed);
  const channel = typeof msg?.method === "string" ? CHANNELS[msg.method] : undefined;
  const result = asPlainObj(asPlainObj(msg?.params)?.result);
  if (!channel || !result) return [];

  const value = asPlainObj(result.value);
  const rawSlot = asPlainObj(result.context)?.slot ?? value?.slot ?? result.slot;
  const slot =
    typeof rawSlot === "number" && Number.isFinite(rawSlot) && rawSlot > 0
      ? Math.floor(rawSlot)
      : null;

  const holder = asPlainObj(value?.block) ?? value ?? result;
  const named: { signature: unknown; err?: unknown }[] = [
    ...asList(holder.signatures).map((signature) => ({ signature })),
    ...[...asList(holder.transactions), ...asList(holder.txs)].map((item) => {
      const tx = asPlainObj(item);
      const signature = tx?.signature ?? asList(asPlainObj(tx?.transaction)?.signatures)[0];
      return { signature, err: tx?.err ?? asPlainObj(tx?.meta)?.err };
    }),
  ];
  if (named.length === 0) named.push({ signature: holder.signature, err: holder.err });

  const arrivals: ExtractedTxArrival[] = [];
  for (const { signature: raw, err } of named) {
    const signature = typeof raw === "string" ? raw.trim() : "";
    if (!SIG_RE.test(signature)) continue;
    arrivals.push({ signature, slot, channel, failed: err !== undefined && err !== null });
  }
  return arrivals;
}

/**
 * What the two rails ask for. The other node sends the logs of a transaction. Ours has no logs, it sends the signatures of
 * a block as soon as it has the block, and those of its parts before that if `early` is wanted.
 */
export function raceRequests(
  programId: string | null,
  early: boolean,
): { blood: string[]; competitor: string[] } {
  const ask = (id: number, method: string, params: unknown[]) =>
    JSON.stringify({ jsonrpc: "2.0", id, method, params });
  const filter = programId ? { mentions: [programId] } : "all";
  const processed = { commitment: "processed" };
  const blocks = ask(3, "blockSubscribe", [
    programId ? { mentionsAccountOrProgram: programId } : "all",
    {
      commitment: "confirmed",
      encoding: "base64",
      transactionDetails: "signatures",
      showRewards: false,
      maxSupportedTransactionVersion: 1,
    },
  ]);
  const spec = early ? [ask(2, "bloodSpecSubscribe", [filter, processed])] : [];
  return { blood: [...spec, blocks], competitor: [ask(1, "logsSubscribe", [filter, processed])] };
}

/**
 * Linear-interpolated percentile (R-7) over an array of finite signed deltas (ms).
 * Supports positive, zero, and negative lead values cleanly without NaN.
 */
export function computePercentile(
  values: readonly number[],
  percentile: number,
): number | null {
  const valid = values
    .filter((v) => Number.isFinite(v))
    .sort((a, b) => a - b);
  if (valid.length === 0) return null;

  const clampedP = Math.max(0, Math.min(100, percentile));
  if (valid.length === 1) return round1(valid[0]);

  const pos = (clampedP / 100) * (valid.length - 1);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  const frac = pos - lo;
  const raw = valid[lo] + (valid[hi] - valid[lo]) * frac;
  return round1(raw);
}

/**
 * Aggregates honest scoreboard statistics across all signature-matched transactions.
 */
export function computeRaceStats(matches: readonly RaceMatch[]): RaceStats {
  const deltas: number[] = [];
  let bloodWins = 0;
  let competitorWins = 0;
  let ties = 0;
  let sum = 0;

  for (const m of matches) {
    if (!Number.isFinite(m.deltaMs)) continue;
    deltas.push(m.deltaMs);
    sum += m.deltaMs;
    if (m.deltaMs > 0) bloodWins += 1;
    else if (m.deltaMs < 0) competitorWins += 1;
    else ties += 1;
  }

  const matchedCount = deltas.length;
  if (matchedCount === 0) {
    return {
      matchedCount: 0,
      medianLeadMs: null,
      p95LeadMs: null,
      p5LeadMs: null,
      meanLeadMs: null,
      bloodWins: 0,
      competitorWins: 0,
      ties: 0,
      bloodWinRatePct: null,
    };
  }

  return {
    matchedCount,
    medianLeadMs: computePercentile(deltas, 50),
    p95LeadMs: computePercentile(deltas, 95),
    p5LeadMs: computePercentile(deltas, 5),
    meanLeadMs: round1(sum / matchedCount),
    bloodWins,
    competitorWins,
    ties,
    bloodWinRatePct: round1((bloodWins / matchedCount) * 100),
  };
}

interface PendingEntry {
  signature: string;
  slot: number | null;
  bloodArrivedMs: number | null;
  competitorArrivedMs: number | null;
  bloodChannel: BloodArrivalChannel | null;
  firstSeenMs: number;
}

export interface SignatureJoiner {
  record: (
    side: RaceSide,
    signature: string,
    arrivedMs: number,
    slot?: number | null,
    channel?: BloodArrivalChannel,
    nowWallMs?: number,
  ) => RaceMatch | null;
  getCounts: () => {
    bloodSeen: number;
    competitorSeen: number;
    pendingCount: number;
    matchedCount: number;
  };
  reset: () => void;
}

/**
 * Bounded, deterministic client-clock signature joiner for two concurrent WebSocket rails.
 * Computes `deltaMs = competitorArrivedMs - bloodArrivedMs` on first arrival per side.
 */
export function createSignatureJoiner(options?: {
  maxPending?: number;
  maxMatchedMemory?: number;
  ttlMs?: number;
}): SignatureJoiner {
  const maxPending = Math.max(32, options?.maxPending ?? 4_000);
  const maxMatchedMemory = Math.max(64, options?.maxMatchedMemory ?? 4_000);
  const ttlMs = Math.max(2_000, options?.ttlMs ?? 30_000);

  const pending = new Map<string, PendingEntry>();
  const matchedSigs = new Set<string>();
  const seenBlood = new Set<string>();
  const seenCompetitor = new Set<string>();

  let bloodSeen = 0;
  let competitorSeen = 0;
  let matchedCount = 0;

  const pruneBounded = (set: Set<string>, limit: number) => {
    while (set.size > limit) {
      const oldest = set.values().next().value;
      if (oldest === undefined) break;
      set.delete(oldest);
    }
  };

  const prunePending = (nowMs: number) => {
    if (pending.size > maxPending) {
      while (pending.size > maxPending) {
        const oldest = pending.keys().next().value;
        if (oldest === undefined) break;
        pending.delete(oldest);
      }
    }
    for (const [sig, entry] of pending) {
      if (nowMs - entry.firstSeenMs > ttlMs) {
        pending.delete(sig);
      } else {
        break;
      }
    }
  };

  return {
    record(
      side,
      rawSignature,
      arrivedMs,
      slot = null,
      channel = "logs",
      nowWallMs = Date.now(),
    ) {
      const signature = rawSignature.trim();
      if (!signature || !Number.isFinite(arrivedMs)) return null;

      if (side === "blood") {
        if (!seenBlood.has(signature)) {
          seenBlood.add(signature);
          pruneBounded(seenBlood, maxMatchedMemory);
          bloodSeen += 1;
        }
      } else if (!seenCompetitor.has(signature)) {
        seenCompetitor.add(signature);
        pruneBounded(seenCompetitor, maxMatchedMemory);
        competitorSeen += 1;
      }

      if (matchedSigs.has(signature)) return null;

      prunePending(arrivedMs);

      const existing = pending.get(signature);
      if (!existing) {
        pending.set(signature, {
          signature,
          slot: slot !== null && slot > 0 ? Math.floor(slot) : null,
          bloodArrivedMs: side === "blood" ? arrivedMs : null,
          competitorArrivedMs: side === "competitor" ? arrivedMs : null,
          bloodChannel: side === "blood" ? channel : null,
          firstSeenMs: arrivedMs,
        });
        return null;
      }

      if (side === "blood") {
        if (existing.bloodArrivedMs !== null) return null;
        existing.bloodArrivedMs = arrivedMs;
        existing.bloodChannel = channel;
      } else {
        if (existing.competitorArrivedMs !== null) return null;
        existing.competitorArrivedMs = arrivedMs;
      }

      if (existing.slot === null && slot !== null && slot > 0) {
        existing.slot = Math.floor(slot);
      }

      if (existing.bloodArrivedMs === null || existing.competitorArrivedMs === null) {
        return null;
      }

      pending.delete(signature);
      matchedSigs.add(signature);
      pruneBounded(matchedSigs, maxMatchedMemory);
      matchedCount += 1;

      const deltaMs = round1(existing.competitorArrivedMs - existing.bloodArrivedMs);
      const winner = deltaMs > 0 ? "blood" : deltaMs < 0 ? "competitor" : "tie";

      return {
        signature,
        slot: existing.slot,
        bloodArrivedMs: existing.bloodArrivedMs,
        competitorArrivedMs: existing.competitorArrivedMs,
        deltaMs,
        winner,
        bloodChannel: existing.bloodChannel ?? "logs",
        matchedAt: nowWallMs,
      };
    },
    getCounts() {
      return {
        bloodSeen,
        competitorSeen,
        pendingCount: pending.size,
        matchedCount,
      };
    },
    reset() {
      pending.clear();
      matchedSigs.clear();
      seenBlood.clear();
      seenCompetitor.clear();
      bloodSeen = 0;
      competitorSeen = 0;
      matchedCount = 0;
    },
  };
}

// --- PURE_TESTABLE_END ---

/** How many transactions a race is long, and how many seconds nobody has to wait any longer. */
const LONG = 140;
const LAST_MS = 45_000;
/** Without a transaction that both told of by then, one of them does not answer. */
const SILENT_MS = 14_000;
/** How often the page takes in what came. A render for every transaction would hold up the clock. */
const TAKE_MS = 250;
const WAITING = 30_000;
/** A line that breaks before anything came is opened again so often, after a short rest. */
const TRIES = 3;
const REST_MS = 500;

const RIVALS: [key: RaceCompetitorPreset, name: string][] = [["publicnode", "PublicNode"], ["solana", "Solana"], ["custom", "Yours"]];

const OURS = atNode(BLOOD_WS_ENDPOINT);
const ASKED = raceRequests(RACE_PROGRAM, true);
const methods = (questions: string[]) => questions.map((question) => (JSON.parse(question) as { method: string }).method);

/** Opens both sockets at the same moment and tells of every transaction that came through both. Gives back how many each of
 *  them told of, and how to close them. */
function race(other: string, told: (match: RaceMatch) => void, lost: (side: RaceSide) => void): { heard: () => Record<RaceSide, number>; close: () => void } {
  const joiner = createSignatureJoiner({ maxPending: WAITING, maxMatchedMemory: WAITING });
  const heard = () => ({ blood: joiner.getCounts().bloodSeen, competitor: joiner.getCounts().competitorSeen });
  const sockets: Partial<Record<RaceSide, WebSocket>> = {};
  const again: ReturnType<typeof setTimeout>[] = [];
  const open = (side: RaceSide, url: string, questions: string[], left = TRIES) => {
    const socket = (sockets[side] = new WebSocket(url));
    socket.onopen = () => questions.forEach((question) => socket.send(question));
    socket.onclose = () => (heard()[side] || left === 1 ? lost(side) : again.push(setTimeout(() => open(side, url, questions, left - 1), REST_MS)));
    socket.onmessage = ({ data }) => {
      const at = performance.now();
      if (typeof data !== "string") return;
      for (const { signature, slot, channel } of extractWsTxArrivals(data)) {
        const match = joiner.record(side, signature, at, slot, channel);
        if (match) told(match);
      }
    };
  };
  open("blood", OURS, ASKED.blood);
  open("competitor", other, ASKED.competitor);
  const silent = setTimeout(() => {
    const { blood, competitor } = heard();
    if (!blood || !competitor) lost(blood ? "competitor" : "blood");
  }, SILENT_MS);
  const close = () => {
    for (const timer of [silent, ...again]) clearTimeout(timer);
    for (const socket of Object.values(sockets)) {
      socket.onopen = socket.onmessage = socket.onclose = null;
      socket.close();
    }
  };
  return { heard, close };
}

export function RaceClient() {
  const [sea] = useState(() => new Regatta());
  const [rival, setRival] = useState<RaceCompetitorPreset>("publicnode");
  const [address, setAddress] = useState("");
  const [heard, setHeard] = useState({ blood: 0, competitor: 0 });
  const [since, setSince] = useState(0);
  const [matches, setMatches] = useState<RaceMatch[]>([]);
  const [state, setState] = useState<"rest" | "runs" | "done">("rest");
  const [problem, setProblem] = useState("");
  const stop = useRef<() => void>(() => {});
  useEffect(() => () => stop.current(), []);

  // Of an address that somebody typed only the host is shown: what follows it may be a key.
  const name = rival === "custom" ? (address.trim() ? redactCompetitorHost(address) : "Your node") : RIVALS.find(([key]) => key === rival)![1];

  const clear = () => {
    stop.current();
    sea.start();
    setMatches([]);
    setHeard({ blood: 0, competitor: 0 });
    setProblem("");
    setState("rest");
  };
  const start = () => {
    clear();
    const asked = rival === "custom" ? validateCustomWssUrl(address) : { ok: true as const, url: RACE_COMPETITOR_PRESETS[rival].url };
    if (!asked.ok) return setProblem(asked.reason);
    setSince(performance.now());
    setState("runs");

    const came: RaceMatch[] = [];
    const end = (said: string) => {
      stop.current();
      take();
      if (came.length) sea.finish();
      setState(came.length ? "done" : "rest");
      setProblem(came.length ? "" : said);
    };
    const take = () => {
      setHeard(run.heard());
      const { medianLeadMs } = computeRaceStats(came);
      if (medianLeadMs === null) return;
      sea.stand(came.length / LONG, medianLeadMs);
      setMatches([...came]);
    };
    const told = (match: RaceMatch) => {
      if (came.length === LONG) return;
      came.push(match);
      if (match.winner !== "tie") sea.tell(match.winner === "blood" ? "ours" : "theirs");
      if (came.length === LONG) end("");
    };
    const run = race(asked.url, told, (side) => end(side === "blood" ? "Our node does not answer right now." : `${name} does not answer.`));
    const timers = [setInterval(take, TAKE_MS), setTimeout(() => end(`${name} does not answer.`), LAST_MS)] as const;
    stop.current = () => {
      run.close();
      clearInterval(timers[0]);
      clearTimeout(timers[1]);
    };
  };

  const keep = async () => {
    const picture = lead !== null && (await racePicture({ lead, other: name, many: matches.length, at: new Date(matches[matches.length - 1].matchedAt) }));
    if (!picture) return;
    const link = Object.assign(document.createElement("a"), { href: URL.createObjectURL(picture), download: "blood-race.png" });
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 10_000);
  };

  const { medianLeadMs: lead, bloodWins, competitorWins } = computeRaceStats(matches);
  const best = Math.max(...matches.map(({ deltaMs }) => deltaMs), 0);

  return (
    <>
      <Panorama
        title="The race"
        lead="Our node against another: who hears of transactions first?"
        show={sea}
        high="lg:min-h-[640px]"
        over={
          <p className="absolute right-0 top-0 text-right max-lg:inset-x-0" aria-live={state === "done" ? "polite" : "off"}>
            {lead !== null && (
              <>
                <span className="figures block text-[clamp(3.6rem,8.4vw,7.2rem)] leading-[0.95]"><NumberFlow value={Math.round(Math.abs(lead))} suffix=" ms" locales="en-US" /></span>
                <span className="mt-2 block text-[clamp(1.25rem,2vw,1.7rem)] font-semibold leading-tight">{lead >= 0 ? "ahead of" : "behind"} {name}</span>
              </>
            )}
          </p>
        }
      >
        <div className="flex flex-wrap gap-1 sm:gap-2" role="group" aria-label="Against">
          {RIVALS.map(([key, label]) => (
            <button key={key} type="button" aria-pressed={rival === key} onClick={() => { clear(); setRival(key); }} className={`h-12 rounded-[12px] border px-3.5 text-[17px] font-semibold transition-colors ${rival === key ? "border-white/45 bg-black/75 text-white" : "border-transparent text-white/70 hover:text-white"}`}>{label}</button>
          ))}
        </div>
        <form onSubmit={(event) => { event.preventDefault(); start(); }} className="mt-3 flex w-0 min-w-full gap-3">
          {rival === "custom" && <input value={address} onChange={(event) => setAddress(event.target.value)} placeholder="wss://" aria-label="Address of your node" spellCheck={false} autoComplete="off" className="h-[54px] min-w-0 flex-1 rounded-[13px] border border-white/25 bg-black/80 px-4 text-[17px] outline-none placeholder:text-white/50 focus:border-white/45" />}
          <button type="submit" disabled={state === "runs"} className="h-[54px] rounded-[13px] bg-blood px-9 text-[18px] font-[650] text-white transition-opacity disabled:opacity-50">{state === "done" ? "Again" : "Start"}</button>
          {state === "done" && rival !== "custom" && <button type="button" onClick={() => void keep()} className="flex h-[54px] items-center gap-2.5 whitespace-nowrap rounded-[13px] border border-white/25 bg-black/75 px-4 text-[17px] font-semibold transition-colors hover:border-white/60"><DownloadSimple size={20} weight="bold" /> Save picture</button>}
        </form>
        {problem && <p role="alert" className="mt-3 max-w-[34ch] text-[17px] leading-snug text-accent">{problem}</p>}
      </Panorama>

      <Lanes
        lanes={[
          { side: "ours", name: "Blood", address: OURS, asks: methods(ASKED.blood), heard: heard.blood },
          { side: "theirs", name, address: rival === "custom" ? "wss://" + (address.trim() ? name : "") : RACE_COMPETITOR_PRESETS[rival].url, asks: methods(ASKED.competitor), heard: heard.competitor },
        ]}
      />

      {matches.length > 0 && (
        <>
          <Figures items={[[count(bloodWins), "first from us"], [count(competitorWins), "first from them"], [`${count(Math.round(best))} ms`, "best lead"]]} />
          <Drips list={matches} most={LONG} since={since} other={name} />
        </>
      )}

      <Fold name="How it is measured">
        <div className="max-w-[68ch] space-y-4 text-[17px] leading-[1.6] text-white/80">
          <p>Your browser opens a line to both nodes at the same moment and asks both for the transactions of Raydium. Its own clock notes when each of them tells of one. After {LONG} transactions the race is over, and the number is the middle one of all leads.</p>
          <p>Our node tells of a transaction as soon as that part of the block is here, before it has run. The other one runs it first and sends its logs along, so a part of the lead is that work and the size of the logs.</p>
          <p>Our node stands in Amsterdam. Blocks that are made close by reach it sooner than those from the other side of the world.</p>
        </div>
      </Fold>
    </>
  );
}
