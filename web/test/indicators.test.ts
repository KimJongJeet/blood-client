import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { Candle } from "../src/lib/candles.ts";
import {
  computeBollinger,
  computeEma,
  computeIndicatorSnapshot,
  computeVwap,
  DEFAULT_INDICATORS,
  INDICATOR_META,
  toHeikinAshi,
  type IndicatorId,
  type IndicatorPrefs,
} from "../src/components/market/chart/indicators.ts";

function makeCandle(
  time: number,
  open: number,
  high: number,
  low: number,
  close: number,
  volume = 100,
): Candle {
  return { time, open, high, low, close, volume };
}

function makeCloseSeries(closes: number[], startTime = 1_700_000_000, step = 60, volume = 100): Candle[] {
  return closes.map((close, idx) => {
    const open = idx === 0 ? close : closes[idx - 1];
    const high = Math.max(open, close) * 1.02;
    const low = Math.min(open, close) * 0.98;
    return makeCandle(startTime + idx * step, open, high, low, close, volume);
  });
}

function assertClose(actual: number | undefined, expected: number, epsilon = 1e-10, message?: string): void {
  assert.ok(actual !== undefined && Number.isFinite(actual), `${message ?? "value"} should be finite, got ${actual}`);
  assert.ok(
    Math.abs(actual - expected) <= epsilon,
    `${message ?? "value"}: expected ${expected} ± ${epsilon}, got ${actual}`,
  );
}

describe("indicator metadata contract", () => {
  test("DEFAULT_INDICATORS defaults every indicator to false", () => {
    assert.deepEqual(DEFAULT_INDICATORS, {
      ema9: false,
      ema20: false,
      ema50: false,
      vwap: false,
      bb: false,
    });
  });

  test("INDICATOR_META defines all five indicators with required styling fields", () => {
    const ids: IndicatorId[] = ["ema9", "ema20", "ema50", "vwap", "bb"];
    assert.deepEqual(Object.keys(INDICATOR_META), ids);
    assert.equal(INDICATOR_META.ema9.color, "#f59e0b");
    assert.equal(INDICATOR_META.ema20.color, "#d6d3d1");
    assert.equal(INDICATOR_META.ema50.color, "#e05260");
    assert.equal(INDICATOR_META.vwap.color, "#f7f4f3");
    assert.equal(INDICATOR_META.bb.color, "#71717a");
    for (const id of ids) {
      assert.ok(INDICATOR_META[id].label.length > 0);
      assert.ok(INDICATOR_META[id].short.length > 0);
      assert.ok(INDICATOR_META[id].description.length > 0);
    }
  });
});

describe("toHeikinAshi", () => {
  test("returns an empty array for empty input", () => {
    assert.deepEqual(toHeikinAshi([]), []);
  });

  test("computes exact multi-step Heikin Ashi values while preserving time and volume", () => {
    const raw: Candle[] = [
      makeCandle(100, 10, 14, 8, 12, 50),
      makeCandle(160, 12, 18, 11, 15, 80),
      makeCandle(220, 15, 16, 13, 14, 30),
      makeCandle(280, 14, 15, 9, 10, 120),
    ];
    const snapshotBefore = structuredClone(raw);

    const ha = toHeikinAshi(raw);
    assert.deepEqual(raw, snapshotBefore, "input candles must not be mutated");
    assert.equal(ha.length, 4);

    // Candle 0: haClose = (10+14+8+12)/4 = 11, haOpen = (10+12)/2 = 11, haHigh = 14, haLow = 8
    assert.deepEqual(ha[0], { time: 100, open: 11, high: 14, low: 8, close: 11, volume: 50 });

    // Candle 1: haClose = (12+18+11+15)/4 = 14, haOpen = (11+11)/2 = 11, haHigh = 18, haLow = 11
    assert.deepEqual(ha[1], { time: 160, open: 11, high: 18, low: 11, close: 14, volume: 80 });

    // Candle 2: haClose = (15+16+13+14)/4 = 14.5, haOpen = (11+14)/2 = 12.5, haHigh = 16, haLow = min(13, 12.5, 14.5) = 12.5
    assert.deepEqual(ha[2], { time: 220, open: 12.5, high: 16, low: 12.5, close: 14.5, volume: 30 });

    // Candle 3: haClose = (14+15+9+10)/4 = 12, haOpen = (12.5+14.5)/2 = 13.5, haHigh = 15, haLow = 9
    assert.deepEqual(ha[3], { time: 280, open: 13.5, high: 15, low: 9, close: 12, volume: 120 });
  });

  test("preserves OHLC invariants across volatile candles", () => {
    const candles: Candle[] = [
      makeCandle(1, 0.00012, 0.00019, 0.00009, 0.00016, 1500),
      makeCandle(2, 0.00016, 0.00028, 0.00014, 0.00025, 2200),
      makeCandle(3, 0.00025, 0.00026, 0.00011, 0.00012, 4100),
      makeCandle(4, 0.00012, 0.00013, 0.00008, 0.00009, 800),
      makeCandle(5, 0.00009, 0.00021, 0.000085, 0.00019, 3600),
    ];

    const ha = toHeikinAshi(candles);
    assert.equal(ha.length, candles.length);

    for (let i = 0; i < ha.length; i += 1) {
      const c = ha[i];
      assert.equal(c.time, candles[i].time);
      assert.equal(c.volume, candles[i].volume);
      assert.ok(c.high >= Math.max(c.open, c.close), `haHigh >= max(haOpen, haClose) at index ${i}`);
      assert.ok(c.low <= Math.min(c.open, c.close), `haLow <= min(haOpen, haClose) at index ${i}`);
      assert.ok(c.high >= candles[i].high, `haHigh >= rawHigh at index ${i}`);
      assert.ok(c.low <= candles[i].low, `haLow <= rawLow at index ${i}`);
      assert.ok(c.high >= c.low, `haHigh >= haLow at index ${i}`);
    }
  });

  test("skips non-finite candles and clamps invalid volumes to zero", () => {
    const dirty: Candle[] = [
      makeCandle(10, Number.NaN, 12, 8, 11, 100),
      makeCandle(20, 10, 14, 8, 12, Number.NaN),
      makeCandle(30, 12, Number.POSITIVE_INFINITY, 10, 13, 50),
      makeCandle(40, 12, 16, 10, 14, -25),
    ];

    const ha = toHeikinAshi(dirty);
    assert.equal(ha.length, 2);
    assert.deepEqual(ha[0], { time: 20, open: 11, high: 14, low: 8, close: 11, volume: 0 });
    // Second valid candle uses ha[0] for haOpen = (11 + 11) / 2 = 11, haClose = (12 + 16 + 10 + 14) / 4 = 13
    assert.deepEqual(ha[1], { time: 40, open: 11, high: 16, low: 10, close: 13, volume: 0 });
  });
});

describe("computeEma", () => {
  test("returns empty array for short inputs or invalid periods", () => {
    const shortSeries = makeCloseSeries([10, 11, 12, 13, 14]);
    assert.deepEqual(computeEma([], 9), []);
    assert.deepEqual(computeEma(shortSeries, 9), []);
    assert.deepEqual(computeEma(shortSeries, 0), []);
    assert.deepEqual(computeEma(shortSeries, -3), []);
    assert.deepEqual(computeEma(shortSeries, 2.5), []);
    assert.deepEqual(computeEma(shortSeries, Number.NaN), []);
  });

  test("computes exact EMA 9 math seeded by SMA(9)", () => {
    const closes = [10, 11, 12, 13, 14, 15, 16, 17, 18, 28, 18];
    const candles = makeCloseSeries(closes, 1000, 60);
    const ema = computeEma(candles, 9);

    assert.equal(ema.length, closes.length - 9 + 1);
    assert.equal(ema[0].time, candles[8].time);
    assert.equal(ema[1].time, candles[9].time);
    assert.equal(ema[2].time, candles[10].time);

    const k = 2 / (9 + 1); // 0.2
    const seed = (10 + 11 + 12 + 13 + 14 + 15 + 16 + 17 + 18) / 9; // 14
    const step1 = 28 * k + seed * (1 - k); // 16.8
    const step2 = 18 * k + step1 * (1 - k); // 17.04

    assertClose(ema[0].value, seed);
    assertClose(ema[1].value, step1);
    assertClose(ema[2].value, step2);
  });

  test("computes exact EMA 20 and EMA 50 on longer linear sequences", () => {
    const closes = Array.from({ length: 60 }, (_, i) => 100 + i * 2);
    const candles = makeCloseSeries(closes, 10_000, 60);

    const ema20 = computeEma(candles, 20);
    const ema50 = computeEma(candles, 50);

    assert.equal(ema20.length, 41);
    assert.equal(ema50.length, 11);

    // Verify EMA 20 seed = average of 100, 102, ..., 138 = 119
    assert.equal(ema20[0].time, candles[19].time);
    assertClose(ema20[0].value, 119);
    const k20 = 2 / 21;
    let expected20 = 119;
    for (let i = 20; i < closes.length; i += 1) {
      expected20 = closes[i] * k20 + expected20 * (1 - k20);
      assertClose(ema20[i - 19].value, expected20);
    }

    // Verify EMA 50 seed = average of 100, 102, ..., 198 = 149
    assert.equal(ema50[0].time, candles[49].time);
    assertClose(ema50[0].value, 149);
    const k50 = 2 / 51;
    let expected50 = 149;
    for (let i = 50; i < closes.length; i += 1) {
      expected50 = closes[i] * k50 + expected50 * (1 - k50);
      assertClose(ema50[i - 49].value, expected50);
    }

    // In a rising trend, faster EMA stays above slower EMA and both lag below close
    const lastClose = closes.at(-1)!;
    assert.ok(lastClose > ema20.at(-1)!.value);
    assert.ok(ema20.at(-1)!.value > ema50.at(-1)!.value);
  });

  test("handles period 1, constant series, and non-finite candles safely", () => {
    const flat = makeCloseSeries([42, 42, 42, 42, 42, 42, 42, 42, 42, 42]);
    const ema1 = computeEma(flat, 1);
    assert.equal(ema1.length, flat.length);
    for (const point of ema1) assertClose(point.value, 42);

    const ema9 = computeEma(flat, 9);
    assert.equal(ema9.length, 2);
    for (const point of ema9) assertClose(point.value, 42);

    const dirty: Candle[] = [
      makeCandle(1, 10, 10, 10, 10),
      makeCandle(2, 10, 10, 10, Number.NaN),
      makeCandle(3, 20, 20, 20, 20),
      makeCandle(4, 30, 30, 30, 30),
    ];
    const ema2 = computeEma(dirty, 2);
    assert.equal(ema2.length, 2);
    assert.equal(ema2[0].time, 3);
    assertClose(ema2[0].value, 15);
    assert.equal(ema2[1].time, 4);
    assertClose(ema2[1].value, 30 * (2 / 3) + 15 * (1 / 3));
  });
});

describe("computeVwap", () => {
  test("returns empty array for empty input", () => {
    assert.deepEqual(computeVwap([]), []);
  });

  test("computes exact cumulative volume-weighted typical price", () => {
    const candles: Candle[] = [
      // tp = (12 + 9 + 9) / 3 = 10, vol = 100 -> pv = 1000, vwap = 10
      makeCandle(100, 10, 12, 9, 9, 100),
      // tp = (24 + 18 + 18) / 3 = 20, vol = 300 -> pv = 7000, vol = 400, vwap = 17.5
      makeCandle(160, 18, 24, 18, 18, 300),
      // tp = (16 + 14 + 15) / 3 = 15, vol = 600 -> pv = 16000, vol = 1000, vwap = 16
      makeCandle(220, 15, 16, 14, 15, 600),
    ];

    const vwap = computeVwap(candles);
    assert.equal(vwap.length, 3);
    assert.equal(vwap[0].time, 100);
    assertClose(vwap[0].value, 10);
    assert.equal(vwap[1].time, 160);
    assertClose(vwap[1].value, 17.5);
    assert.equal(vwap[2].time, 220);
    assertClose(vwap[2].value, 16);
  });

  test("falls back cleanly to typical price on zero-volume candles without NaN", () => {
    const candles: Candle[] = [
      // Leading zero-volume candles -> fall back to each candle's typical price
      makeCandle(10, 10, 12, 8, 10, 0),
      makeCandle(20, 15, 18, 12, 15, 0),
      // First positive-volume candle sets cumulative base
      makeCandle(30, 20, 23, 17, 20, 50),
      // Trailing zero-volume candle preserves prior cumulative VWAP
      makeCandle(40, 50, 60, 40, 50, 0),
      // Negative and NaN volumes are treated as zero volume
      makeCandle(50, 40, 45, 35, 40, -100),
      makeCandle(60, 40, 45, 35, 40, Number.NaN),
    ];

    const vwap = computeVwap(candles);
    assert.equal(vwap.length, 6);
    assert.ok(vwap.every((p) => Number.isFinite(p.value)));
    assertClose(vwap[0].value, 10);
    assertClose(vwap[1].value, 15);
    assertClose(vwap[2].value, 20);
    assertClose(vwap[3].value, 20);
    assertClose(vwap[4].value, 20);
    assertClose(vwap[5].value, 20);
  });

  test("skips candles with non-finite high, low, close, or time", () => {
    const candles: Candle[] = [
      makeCandle(10, 10, 12, 9, 9, 100), // tp = 10
      makeCandle(20, 10, Number.NaN, 9, 9, 500),
      makeCandle(30, 20, 24, 18, 18, 100), // tp = 20 -> cum vwap = 15
    ];

    const vwap = computeVwap(candles);
    assert.equal(vwap.length, 2);
    assert.equal(vwap[0].time, 10);
    assertClose(vwap[0].value, 10);
    assert.equal(vwap[1].time, 30);
    assertClose(vwap[1].value, 15);
  });
});

describe("computeBollinger", () => {
  test("returns empty series for short inputs or invalid parameters", () => {
    const shortSeries = makeCloseSeries([1, 2, 3, 4, 5]);
    assert.deepEqual(computeBollinger([]), { upper: [], mid: [], lower: [] });
    assert.deepEqual(computeBollinger(shortSeries), { upper: [], mid: [], lower: [] });
    assert.deepEqual(computeBollinger(shortSeries, 0, 2), { upper: [], mid: [], lower: [] });
    assert.deepEqual(computeBollinger(shortSeries, 3, -1), { upper: [], mid: [], lower: [] });
    assert.deepEqual(computeBollinger(shortSeries, 3, Number.NaN), { upper: [], mid: [], lower: [] });
  });

  test("computes exact population standard deviation and symmetric bands", () => {
    const closes = [10, 12, 14, 16, 18, 14];
    const candles = makeCloseSeries(closes, 500, 60);
    const bb = computeBollinger(candles, 4, 2);

    assert.equal(bb.upper.length, 3);
    assert.equal(bb.mid.length, 3);
    assert.equal(bb.lower.length, 3);

    // Window 0: [10, 12, 14, 16] -> mean = 13, variance = (9+1+1+9)/4 = 5, sigma = sqrt(5)
    const sigma0 = Math.sqrt(5);
    assert.equal(bb.mid[0].time, candles[3].time);
    assert.equal(bb.upper[0].time, candles[3].time);
    assert.equal(bb.lower[0].time, candles[3].time);
    assertClose(bb.mid[0].value, 13);
    assertClose(bb.upper[0].value, 13 + 2 * sigma0);
    assertClose(bb.lower[0].value, 13 - 2 * sigma0);

    // Window 2: [14, 16, 18, 14] -> mean = 15.5, deviations = [-1.5, 0.5, 2.5, -1.5], variance = 11/4 = 2.75
    const sigma2 = Math.sqrt(2.75);
    assertClose(bb.mid[2].value, 15.5);
    assertClose(bb.upper[2].value, 15.5 + 2 * sigma2);
    assertClose(bb.lower[2].value, 15.5 - 2 * sigma2);

    // Symmetry check across every non-clamped point
    for (let i = 0; i < bb.mid.length; i += 1) {
      assert.equal(bb.upper[i].time, bb.mid[i].time);
      assert.equal(bb.lower[i].time, bb.mid[i].time);
      const upperSpread = bb.upper[i].value - bb.mid[i].value;
      const lowerSpread = bb.mid[i].value - bb.lower[i].value;
      assertClose(upperSpread, lowerSpread, 1e-12, `symmetry at index ${i}`);
      assert.ok(bb.lower[i].value >= 0);
    }
  });

  test("clamps lower band to >= 0 on extreme volatility and collapses bands on flat prices", () => {
    // Extreme spike: mean = 2.5075, sigma ~= 4.3258, mean - 2*sigma < 0 -> clamped to 0
    const volatileCandles = makeCloseSeries([0.01, 0.01, 0.01, 10]);
    const volatileBb = computeBollinger(volatileCandles, 4, 2);
    assert.equal(volatileBb.lower.length, 1);
    assert.equal(volatileBb.lower[0].value, 0);
    assert.ok(volatileBb.upper[0].value > volatileBb.mid[0].value);
    assertClose(volatileBb.mid[0].value, 2.5075);

    // Default (20, 2) on flat prices collapses upper === mid === lower
    const flatCandles = makeCloseSeries(Array.from({ length: 25 }, () => 7.5));
    const flatBb = computeBollinger(flatCandles);
    assert.equal(flatBb.mid.length, 6);
    for (let i = 0; i < flatBb.mid.length; i += 1) {
      assert.equal(flatBb.upper[i].value, 7.5);
      assert.equal(flatBb.mid[i].value, 7.5);
      assert.equal(flatBb.lower[i].value, 7.5);
    }
  });
});

describe("computeIndicatorSnapshot", () => {
  const allOn: IndicatorPrefs = {
    ema9: true,
    ema20: true,
    ema50: true,
    vwap: true,
    bb: true,
  };

  const sampleCandles: Candle[] = Array.from({ length: 60 }, (_, i) => {
    const base = 100 + Math.sin(i / 4) * 15 + i * 0.6;
    const open = base - 0.5;
    const close = base + (i % 2 === 0 ? 1.2 : -0.8);
    const high = Math.max(open, close) + 2.5;
    const low = Math.min(open, close) - 2.1;
    const volume = i % 7 === 0 ? 0 : 150 + i * 25;
    return makeCandle(1_700_000_000 + i * 60, open, high, low, close, volume);
  });

  test("returns empty object when all indicators are disabled or index is invalid", () => {
    assert.deepEqual(computeIndicatorSnapshot(sampleCandles, 59, DEFAULT_INDICATORS), {});
    assert.deepEqual(computeIndicatorSnapshot([], 0, allOn), {});
    assert.deepEqual(computeIndicatorSnapshot(sampleCandles, -1, allOn), {});
    assert.deepEqual(computeIndicatorSnapshot(sampleCandles, sampleCandles.length, allOn), {});
    assert.deepEqual(computeIndicatorSnapshot(sampleCandles, 12.5, allOn), {});
    assert.deepEqual(computeIndicatorSnapshot(sampleCandles, Number.NaN, allOn), {});
  });

  test("activates only requested indicators", () => {
    const ema9Only = computeIndicatorSnapshot(sampleCandles, 55, { ...DEFAULT_INDICATORS, ema9: true });
    assert.deepEqual(Object.keys(ema9Only), ["ema9"]);

    const vwapOnly = computeIndicatorSnapshot(sampleCandles, 55, { ...DEFAULT_INDICATORS, vwap: true });
    assert.deepEqual(Object.keys(vwapOnly), ["vwap"]);

    const bbOnly = computeIndicatorSnapshot(sampleCandles, 55, { ...DEFAULT_INDICATORS, bb: true });
    assert.deepEqual(Object.keys(bbOnly), ["bbUpper", "bbMid", "bbLower"]);
  });

  test("respects warmup boundaries and matches full indicator series exactly at every hovered index", () => {
    const ema9ByTime = new Map(computeEma(sampleCandles, 9).map((p) => [p.time, p.value]));
    const ema20ByTime = new Map(computeEma(sampleCandles, 20).map((p) => [p.time, p.value]));
    const ema50ByTime = new Map(computeEma(sampleCandles, 50).map((p) => [p.time, p.value]));
    const vwapByTime = new Map(computeVwap(sampleCandles).map((p) => [p.time, p.value]));
    const bb = computeBollinger(sampleCandles, 20, 2);
    const bbUpperByTime = new Map(bb.upper.map((p) => [p.time, p.value]));
    const bbMidByTime = new Map(bb.mid.map((p) => [p.time, p.value]));
    const bbLowerByTime = new Map(bb.lower.map((p) => [p.time, p.value]));

    for (let i = 0; i < sampleCandles.length; i += 1) {
      const time = sampleCandles[i].time;
      const snap = computeIndicatorSnapshot(sampleCandles, i, allOn);

      assert.equal(snap.ema9, ema9ByTime.get(time), `ema9 mismatch at index ${i}`);
      assert.equal(snap.ema20, ema20ByTime.get(time), `ema20 mismatch at index ${i}`);
      assert.equal(snap.ema50, ema50ByTime.get(time), `ema50 mismatch at index ${i}`);
      assert.equal(snap.vwap, vwapByTime.get(time), `vwap mismatch at index ${i}`);
      assert.equal(snap.bbUpper, bbUpperByTime.get(time), `bbUpper mismatch at index ${i}`);
      assert.equal(snap.bbMid, bbMidByTime.get(time), `bbMid mismatch at index ${i}`);
      assert.equal(snap.bbLower, bbLowerByTime.get(time), `bbLower mismatch at index ${i}`);
    }

    // Explicit warmup assertions
    assert.deepEqual(Object.keys(computeIndicatorSnapshot(sampleCandles, 0, allOn)), ["vwap"]);
    assert.deepEqual(Object.keys(computeIndicatorSnapshot(sampleCandles, 8, allOn)).sort(), ["ema9", "vwap"]);
    assert.deepEqual(Object.keys(computeIndicatorSnapshot(sampleCandles, 19, allOn)).sort(), [
      "bbLower",
      "bbMid",
      "bbUpper",
      "ema20",
      "ema9",
      "vwap",
    ]);
    assert.deepEqual(Object.keys(computeIndicatorSnapshot(sampleCandles, 49, allOn)).sort(), [
      "bbLower",
      "bbMid",
      "bbUpper",
      "ema20",
      "ema50",
      "ema9",
      "vwap",
    ]);
  });

  test("omits values when hovering a candle with non-finite fields", () => {
    const withBroken = sampleCandles.slice(0, 25);
    withBroken[24] = makeCandle(withBroken[24].time, 100, Number.NaN, 98, Number.NaN, 200);
    const snap = computeIndicatorSnapshot(withBroken, 24, allOn);
    assert.deepEqual(snap, {});
  });
});
