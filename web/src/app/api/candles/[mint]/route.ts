import { type Candle, clean, mergeCandleSeries, type Step } from "@/lib/candles";
import { readMarket, RESTART_SECONDS } from "@/lib/node";
import { readOurCandles } from "@/lib/ours-read";
import { isTooMuch } from "@/lib/pace";
import { ADDRESS, refuse } from "@/lib/rpc";

export const dynamic = "force-dynamic";

const STEP_SECONDS: Record<Step, number> = {
  "1s": 1,
  "15s": 15,
  "1m": 60,
  "5m": 300,
  "15m": 900,
  "1h": 3600,
  "4h": 14400,
  "1d": 86400,
};

const CANDLES_RATE_LIMIT = 240;
const DEFAULT_COUNT = 500;
const MAX_COUNT = 1_000;
const RING_CACHE_MAX = 400;
const RING_CACHE_TTL_MS = RESTART_SECONDS * 1_000;
const RING_CANDLES_MAX = 1_000;
const POSITIVE_INT = /^[1-9]\d{0,11}$/;
const COUNT_INT = /^\d{1,4}$/;

const BLOOD_HEADERS = {
  "X-Blood-Source": "blood-svm",
  "X-Blood-Rpc-Calls": "0",
  "cache-control": `public, max-age=0, s-maxage=2, stale-while-revalidate=10, stale-if-error=${RESTART_SECONDS}`,
} as const;

const NONE_HEADERS = {
  "X-Blood-Source": "none",
  "X-Blood-Rpc-Calls": "0",
  "cache-control": "public, max-age=0, s-maxage=3",
} as const;

const UNAVAILABLE_HEADERS = {
  "X-Blood-Source": "none",
  "X-Blood-Rpc-Calls": "0",
  "cache-control": "no-store",
} as const;

type RingEntry = {
  whole: boolean;
  candles: Candle[];
  updatedAt: number;
};

/** Bounded in-memory ring cache keyed by `(mint, step, what, unit)` so brief Blood SVM restarts serve seamless candles. */
const ringCache = new Map<string, RingEntry>();

/** Nobody sees more digits than these on a chart, and all of them together were half of the answer. */
const brief = (n: number) => Number(n.toPrecision(7));
const short = ({ time, open, high, low, close, volume }: Candle): Candle => ({ time, open: brief(open), high: brief(high), low: brief(low), close: brief(close), volume: brief(volume) });

function isStep(value: string): value is Step {
  return Object.hasOwn(STEP_SECONDS, value);
}

function readWarmEntry(key: string, now: number): RingEntry | null {
  const entry = ringCache.get(key);
  if (!entry) return null;
  if (now - entry.updatedAt > RING_CACHE_TTL_MS) {
    ringCache.delete(key);
    return null;
  }
  return entry;
}

function writeWarmEntry(key: string, whole: boolean, candles: Candle[], before: number | null, now: number): void {
  if (!candles.length) return;
  const existing = readWarmEntry(key, now);
  const merged = existing
    ? before === null
      ? mergeCandleSeries(existing.candles, candles)
      : mergeCandleSeries(candles, existing.candles)
    : candles;
  const bounded = merged.length > RING_CANDLES_MAX ? merged.slice(-RING_CANDLES_MAX) : merged;

  // Refresh LRU/ring position.
  ringCache.delete(key);

  if (ringCache.size >= RING_CACHE_MAX) {
    for (const [entryKey, entry] of ringCache) {
      if (now - entry.updatedAt > RING_CACHE_TTL_MS) ringCache.delete(entryKey);
    }
    while (ringCache.size >= RING_CACHE_MAX) {
      const oldestKey = ringCache.keys().next().value;
      if (oldestKey === undefined) break;
      ringCache.delete(oldestKey);
    }
  }

  ringCache.set(key, {
    whole: before === null ? whole : existing ? existing.whole || whole : whole,
    candles: bounded,
    updatedAt: now,
  });
}

function serveFromWarmCache(key: string, count: number, before: number | null, now: number): Response | null {
  const entry = readWarmEntry(key, now);
  if (!entry) return null;
  const filtered = before !== null ? entry.candles.filter((candle) => candle.time < before) : entry.candles;
  const sliced = filtered.length > count ? filtered.slice(-count) : filtered;
  if (!sliced.length && !(before !== null && entry.whole)) return null;
  return Response.json(
    { whole: entry.whole, candles: sliced, source: "blood-svm" },
    { status: 200, headers: BLOOD_HEADERS },
  );
}

/**
 * The candles of a coin (`GET /api/candles/[mint]`), from our own price engine (`/market/candles/...`).
 * The last answers are kept for a while, so that a chart stands while the engine starts again.
 */
export async function GET(request: Request, { params }: { params: Promise<{ mint: string }> }) {
  if (isTooMuch(request, "candles", CANDLES_RATE_LIMIT)) {
    return refuse("Too many requests. Wait a minute.", 429);
  }

  const { mint } = await params;
  if (!ADDRESS.test(mint)) {
    return refuse("Invalid mint address.", 400);
  }

  const searchParams = new URL(request.url).searchParams;

  const rawStep = searchParams.get("step") ?? "1m";
  if (!isStep(rawStep)) {
    return refuse("Invalid candle step.", 400);
  }
  const step: Step = rawStep;

  const rawWhat = searchParams.get("what") ?? "cap";
  if (rawWhat !== "cap" && rawWhat !== "price") {
    return refuse("Invalid candle metric.", 400);
  }
  const what: "cap" | "price" = rawWhat;

  const rawUnit = searchParams.get("unit") ?? "usd";
  if (rawUnit !== "usd" && rawUnit !== "sol") {
    return refuse("Invalid candle unit.", 400);
  }
  const unit: "usd" | "sol" = rawUnit;

  const rawCount = searchParams.get("count");
  let count = DEFAULT_COUNT;
  if (rawCount !== null && rawCount !== "") {
    if (!COUNT_INT.test(rawCount)) {
      return refuse("Invalid candle count.", 400);
    }
    const parsedCount = Number(rawCount);
    if (!Number.isSafeInteger(parsedCount) || parsedCount < 1 || parsedCount > MAX_COUNT) {
      return refuse("Candle count must be between 1 and 1000.", 400);
    }
    count = parsedCount;
  }

  const rawBefore = searchParams.get("before");
  let before: number | null = null;
  if (rawBefore !== null && rawBefore !== "") {
    if (!POSITIVE_INT.test(rawBefore)) {
      return refuse("Invalid before timestamp.", 400);
    }
    const parsedBefore = Number(rawBefore);
    if (!Number.isSafeInteger(parsedBefore) || parsedBefore <= 0) {
      return refuse("Invalid before timestamp.", 400);
    }
    before = parsedBefore;
  }

  const wide = STEP_SECONDS[step];
  const marketPath = `/market/candles/${mint}/${wide}/${count}${before !== null ? `/${before}` : ""}`;
  const cacheKey = `${mint}:${step}:${what}:${unit}`;
  const now = Date.now();

  const raw = await readMarket(marketPath, 2);

  if (typeof raw === "string") {
    try {
      const parsedJson: unknown = JSON.parse(raw);
      const parsed = readOurCandles(parsedJson, { what, unit });
      if (parsed) {
        const cleaned = clean(parsed.candles).map(short);
        const candles = before !== null ? cleaned.filter((candle) => candle.time < before) : cleaned;
        if (candles.length > 0) {
          writeWarmEntry(cacheKey, parsed.whole, candles, before, now);
          return Response.json(
            { whole: parsed.whole, candles, latest: before === null ? parsed.latest : null, source: "blood-svm" },
            { status: 200, headers: BLOOD_HEADERS },
          );
        }
        if (before !== null) {
          // Blood SVM tracks this mint and confirmed there are no older candles before `before`.
          return Response.json(
            { whole: parsed.whole, candles: [], source: "blood-svm" },
            { status: 200, headers: BLOOD_HEADERS },
          );
        }
        return Response.json(
          { whole: false, candles: [], source: "none" },
          { status: 404, headers: NONE_HEADERS },
        );
      }
    } catch {
      // Fall through to warm ring cache if Blood SVM emitted a truncated payload during restart.
    }
  }

  // Brief Blood SVM restart or transient unavailability: serve from the warm ring cache if present.
  const cached = serveFromWarmCache(cacheKey, count, before, now);
  if (cached) return cached;

  if (raw === null) {
    return Response.json(
      { whole: false, candles: [], source: "none" },
      { status: 404, headers: NONE_HEADERS },
    );
  }

  return Response.json(
    { whole: false, candles: [], source: "none", error: "The candles cannot be read right now." },
    { status: 503, headers: UNAVAILABLE_HEADERS },
  );
}
