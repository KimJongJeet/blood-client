import type { Candle } from "@/lib/candles";

export type ChartStyle = "candles" | "hollow" | "heikin" | "line";
export type IndicatorId = "ema9" | "ema20" | "ema50" | "vwap" | "bb";
export type IndicatorPrefs = Record<IndicatorId, boolean>;
export type IndicatorPoint = { time: number; value: number };
export type BollingerResult = {
  upper: IndicatorPoint[];
  mid: IndicatorPoint[];
  lower: IndicatorPoint[];
};
export type IndicatorValues = {
  ema9?: number;
  ema20?: number;
  ema50?: number;
  vwap?: number;
  bbUpper?: number;
  bbMid?: number;
  bbLower?: number;
};

export const DEFAULT_INDICATORS: IndicatorPrefs = {
  ema9: false,
  ema20: false,
  ema50: false,
  vwap: false,
  bb: false,
};

export const INDICATOR_META: Record<
  IndicatorId,
  { label: string; short: string; color: string; description: string }
> = {
  ema9: { label: "EMA 9", short: "EMA9", color: "#f59e0b", description: "Fast 9-candle exponential moving average" },
  ema20: { label: "EMA 20", short: "EMA20", color: "#d6d3d1", description: "Medium 20-candle exponential moving average" },
  ema50: { label: "EMA 50", short: "EMA50", color: "#e05260", description: "Trend 50-candle exponential moving average" },
  vwap: { label: "VWAP", short: "VWAP", color: "#f7f4f3", description: "Cumulative volume-weighted average price" },
  bb: { label: "Bollinger Bands (20, 2)", short: "BB", color: "#71717a", description: "20-period SMA with ±2σ volatility bands" },
};

const BOLLINGER_DEFAULT_PERIOD = 20;
const BOLLINGER_DEFAULT_MULT = 2;

function isFiniteCloseCandle(candle: Candle | undefined): candle is Candle {
  return candle !== undefined && Number.isFinite(candle.time) && Number.isFinite(candle.close);
}

function isFiniteHlcCandle(candle: Candle | undefined): candle is Candle {
  return (
    candle !== undefined &&
    Number.isFinite(candle.time) &&
    Number.isFinite(candle.high) &&
    Number.isFinite(candle.low) &&
    Number.isFinite(candle.close)
  );
}

function isFiniteOhlcCandle(candle: Candle | undefined): candle is Candle {
  return isFiniteHlcCandle(candle) && Number.isFinite(candle.open);
}

function sanitizeVolume(volume: number): number {
  return Number.isFinite(volume) && volume > 0 ? volume : 0;
}

/**
 * Transforms standard OHLCV candles into Heikin Ashi candles while preserving
 * each candle's timestamp and volume. Non-finite candles are skipped safely.
 */
export function toHeikinAshi(candles: readonly Candle[]): Candle[] {
  if (candles.length === 0) return [];

  const result: Candle[] = [];
  let prevOpen = 0;
  let prevClose = 0;

  for (let i = 0; i < candles.length; i += 1) {
    const candle = candles[i];
    if (!isFiniteOhlcCandle(candle)) continue;

    const haClose = (candle.open + candle.high + candle.low + candle.close) / 4;
    const haOpen = result.length === 0 ? (candle.open + candle.close) / 2 : (prevOpen + prevClose) / 2;
    if (!Number.isFinite(haClose) || !Number.isFinite(haOpen)) continue;

    const haHigh = Math.max(candle.high, haOpen, haClose);
    const haLow = Math.min(candle.low, haOpen, haClose);

    result.push({
      time: candle.time,
      open: haOpen,
      high: haHigh,
      low: haLow,
      close: haClose,
      volume: sanitizeVolume(candle.volume),
    });

    prevOpen = haOpen;
    prevClose = haClose;
  }

  return result;
}

/**
 * Computes an Exponential Moving Average (EMA) over closing prices.
 * Seeds with the simple arithmetic mean of the first `period` valid closes,
 * then applies `ema = close * k + prev * (1 - k)` where `k = 2 / (period + 1)`.
 */
export function computeEma(candles: readonly Candle[], period: number): IndicatorPoint[] {
  if (!Number.isInteger(period) || period < 1 || candles.length < period) return [];

  const points: IndicatorPoint[] = [];
  const k = 2 / (period + 1);
  const decay = 1 - k;
  let validCount = 0;
  let seedSum = 0;
  let ema = 0;

  for (let i = 0; i < candles.length; i += 1) {
    const candle = candles[i];
    if (!isFiniteCloseCandle(candle)) continue;

    validCount += 1;
    if (validCount < period) {
      seedSum += candle.close;
      continue;
    }

    if (validCount === period) {
      seedSum += candle.close;
      ema = seedSum / period;
    } else {
      ema = candle.close * k + ema * decay;
    }

    if (Number.isFinite(ema)) {
      points.push({ time: candle.time, value: ema });
    }
  }

  return points;
}

/**
 * Computes cumulative Volume-Weighted Average Price (VWAP) using typical price
 * `(high + low + close) / 3`. When cumulative volume is zero, falls back cleanly
 * to the candle's typical price so flat zero-volume candles never produce `NaN`.
 */
export function computeVwap(candles: readonly Candle[]): IndicatorPoint[] {
  if (candles.length === 0) return [];

  const points: IndicatorPoint[] = [];
  let cumulativePv = 0;
  let cumulativeVolume = 0;

  for (let i = 0; i < candles.length; i += 1) {
    const candle = candles[i];
    if (!isFiniteHlcCandle(candle)) continue;

    const typicalPrice = (candle.high + candle.low + candle.close) / 3;
    if (!Number.isFinite(typicalPrice)) continue;

    const volume = sanitizeVolume(candle.volume);
    const nextPv = cumulativePv + typicalPrice * volume;
    const nextVolume = cumulativeVolume + volume;
    if (!Number.isFinite(nextPv) || !Number.isFinite(nextVolume)) continue;

    cumulativePv = nextPv;
    cumulativeVolume = nextVolume;

    const value = cumulativeVolume > 0 ? cumulativePv / cumulativeVolume : typicalPrice;
    if (Number.isFinite(value)) {
      points.push({ time: candle.time, value });
    }
  }

  return points;
}

/**
 * Computes rolling Bollinger Bands using a `period`-candle SMA and population
 * standard deviation `σ`, returning aligned `{ upper, mid, lower }` series with
 * the lower band clamped to `>= 0`.
 */
export function computeBollinger(
  candles: readonly Candle[],
  period = BOLLINGER_DEFAULT_PERIOD,
  mult = BOLLINGER_DEFAULT_MULT,
): BollingerResult {
  const empty: BollingerResult = { upper: [], mid: [], lower: [] };
  if (!Number.isInteger(period) || period < 1 || !Number.isFinite(mult) || mult < 0 || candles.length < period) {
    return empty;
  }

  const validTimes: number[] = [];
  const validCloses: number[] = [];

  for (let i = 0; i < candles.length; i += 1) {
    const candle = candles[i];
    if (!isFiniteCloseCandle(candle)) continue;
    validTimes.push(candle.time);
    validCloses.push(candle.close);
  }

  if (validCloses.length < period) return empty;

  const upper: IndicatorPoint[] = [];
  const mid: IndicatorPoint[] = [];
  const lower: IndicatorPoint[] = [];

  for (let i = period - 1; i < validCloses.length; i += 1) {
    let sum = 0;
    for (let j = i - period + 1; j <= i; j += 1) {
      sum += validCloses[j];
    }

    const mean = sum / period;
    if (!Number.isFinite(mean)) continue;

    let squaredDiffSum = 0;
    for (let j = i - period + 1; j <= i; j += 1) {
      const diff = validCloses[j] - mean;
      squaredDiffSum += diff * diff;
    }

    const sigma = Math.sqrt(squaredDiffSum / period);
    const offset = mult * sigma;
    const upperValue = mean + offset;
    const lowerValue = Math.max(0, mean - offset);
    if (!Number.isFinite(upperValue) || !Number.isFinite(lowerValue)) continue;

    const time = validTimes[i];
    upper.push({ time, value: upperValue });
    mid.push({ time, value: mean });
    lower.push({ time, value: lowerValue });
  }

  return { upper, mid, lower };
}

function emaAtIndex(candles: readonly Candle[], index: number, period: number): number | undefined {
  const target = candles[index];
  if (!isFiniteCloseCandle(target)) return undefined;

  const k = 2 / (period + 1);
  const decay = 1 - k;
  let validCount = 0;
  let seedSum = 0;
  let ema = 0;

  for (let i = 0; i <= index; i += 1) {
    const candle = candles[i];
    if (!isFiniteCloseCandle(candle)) continue;

    validCount += 1;
    if (validCount < period) {
      seedSum += candle.close;
      continue;
    }

    if (validCount === period) {
      seedSum += candle.close;
      ema = seedSum / period;
    } else {
      ema = candle.close * k + ema * decay;
    }
  }

  return validCount >= period && Number.isFinite(ema) ? ema : undefined;
}

function vwapAtIndex(candles: readonly Candle[], index: number): number | undefined {
  const target = candles[index];
  if (!isFiniteHlcCandle(target)) return undefined;

  const targetTypical = (target.high + target.low + target.close) / 3;
  if (!Number.isFinite(targetTypical)) return undefined;

  let cumulativePv = 0;
  let cumulativeVolume = 0;
  let value: number | undefined;

  for (let i = 0; i <= index; i += 1) {
    const candle = candles[i];
    if (!isFiniteHlcCandle(candle)) continue;

    const typicalPrice = (candle.high + candle.low + candle.close) / 3;
    if (!Number.isFinite(typicalPrice)) continue;

    const volume = sanitizeVolume(candle.volume);
    const nextPv = cumulativePv + typicalPrice * volume;
    const nextVolume = cumulativeVolume + volume;
    if (!Number.isFinite(nextPv) || !Number.isFinite(nextVolume)) continue;

    cumulativePv = nextPv;
    cumulativeVolume = nextVolume;
    const candidate = cumulativeVolume > 0 ? cumulativePv / cumulativeVolume : typicalPrice;
    if (Number.isFinite(candidate)) {
      value = candidate;
    }
  }

  return value;
}

function bollingerAtIndex(
  candles: readonly Candle[],
  index: number,
  period = BOLLINGER_DEFAULT_PERIOD,
  mult = BOLLINGER_DEFAULT_MULT,
): { upper: number; mid: number; lower: number } | undefined {
  const target = candles[index];
  if (!isFiniteCloseCandle(target)) return undefined;

  const windowCloses = new Array<number>(period);
  let cursor = period - 1;

  for (let i = index; i >= 0 && cursor >= 0; i -= 1) {
    const candle = candles[i];
    if (!isFiniteCloseCandle(candle)) continue;
    windowCloses[cursor] = candle.close;
    cursor -= 1;
  }

  if (cursor >= 0) return undefined;

  let sum = 0;
  for (let j = 0; j < period; j += 1) {
    sum += windowCloses[j];
  }

  const mean = sum / period;
  if (!Number.isFinite(mean)) return undefined;

  let squaredDiffSum = 0;
  for (let j = 0; j < period; j += 1) {
    const diff = windowCloses[j] - mean;
    squaredDiffSum += diff * diff;
  }

  const sigma = Math.sqrt(squaredDiffSum / period);
  const offset = mult * sigma;
  const upper = mean + offset;
  const lower = Math.max(0, mean - offset);
  if (!Number.isFinite(upper) || !Number.isFinite(lower)) return undefined;

  return { upper, mid: mean, lower };
}

/**
 * Computes live values for all enabled indicators at a specific candle index.
 * Designed for zero-allocation crosshair legend reads in O(N) time.
 */
export function computeIndicatorSnapshot(
  candles: readonly Candle[],
  index: number,
  prefs: IndicatorPrefs,
): IndicatorValues {
  if (!Number.isInteger(index) || index < 0 || index >= candles.length) {
    return {};
  }

  if (!prefs.ema9 && !prefs.ema20 && !prefs.ema50 && !prefs.vwap && !prefs.bb) {
    return {};
  }

  const snapshot: IndicatorValues = {};

  if (prefs.ema9) {
    const ema9 = emaAtIndex(candles, index, 9);
    if (ema9 !== undefined) snapshot.ema9 = ema9;
  }

  if (prefs.ema20) {
    const ema20 = emaAtIndex(candles, index, 20);
    if (ema20 !== undefined) snapshot.ema20 = ema20;
  }

  if (prefs.ema50) {
    const ema50 = emaAtIndex(candles, index, 50);
    if (ema50 !== undefined) snapshot.ema50 = ema50;
  }

  if (prefs.vwap) {
    const vwap = vwapAtIndex(candles, index);
    if (vwap !== undefined) snapshot.vwap = vwap;
  }

  if (prefs.bb) {
    const bb = bollingerAtIndex(candles, index, BOLLINGER_DEFAULT_PERIOD, BOLLINGER_DEFAULT_MULT);
    if (bb !== undefined) {
      snapshot.bbUpper = bb.upper;
      snapshot.bbMid = bb.mid;
      snapshot.bbLower = bb.lower;
    }
  }

  return snapshot;
}
