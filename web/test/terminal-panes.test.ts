import assert from "node:assert/strict";
import test from "node:test";
import {
  clampPaneSizes,
  DEFAULT_BUBBLE_HEIGHT,
  DEFAULT_CHART_RATIO,
  DEFAULT_RAIL_WIDTH_2XL,
  DEFAULT_RAIL_WIDTH_XL,
  DEFAULT_TAPE_WIDTH_2XL,
  DEFAULT_TAPE_WIDTH_XL,
  defaultPaneSizes,
  isDefaultPaneSizes,
  MAX_BUBBLE_HEIGHT,
  MAX_RAIL_WIDTH,
  MAX_TAPE_WIDTH,
  MIN_BUBBLE_HEIGHT,
  MIN_CHART_HEIGHT,
  MIN_CHART_WIDTH,
  MIN_RAIL_WIDTH,
  MIN_TABLES_HEIGHT,
  MIN_TAPE_WIDTH,
  parsePaneSizes,
  resizeBubbleDivider,
  resizeChartDivider,
  resizeRailDivider,
  resizeTapeDivider,
} from "../src/lib/terminal-panes.ts";

test("defaultPaneSizes scales cleanly between xl (1440) and 2xl (1600+)", () => {
  const xl = defaultPaneSizes(1440);
  assert.equal(xl.tapeWidth, DEFAULT_TAPE_WIDTH_XL);
  assert.equal(xl.railWidth, DEFAULT_RAIL_WIDTH_XL);
  assert.equal(xl.chartRatio, DEFAULT_CHART_RATIO);
  assert.equal(xl.bubbleHeight, DEFAULT_BUBBLE_HEIGHT);
  assert.equal(isDefaultPaneSizes(xl, 1440), true);

  const wide = defaultPaneSizes(1920);
  assert.equal(wide.tapeWidth, DEFAULT_TAPE_WIDTH_2XL);
  assert.equal(wide.railWidth, DEFAULT_RAIL_WIDTH_2XL);
  assert.equal(isDefaultPaneSizes(wide, 1920), true);
});

test("clampPaneSizes always preserves MIN_CHART_WIDTH even when shrinking from 1920 to 1280", () => {
  const huge = { tapeWidth: 460, railWidth: 520, chartRatio: 0.95, bubbleHeight: 900 };
  const clamped = clampPaneSizes(huge, { width: 1280, height: 740, showTape: true });

  assert.ok(1280 - clamped.tapeWidth - clamped.railWidth >= MIN_CHART_WIDTH);
  assert.ok(clamped.tapeWidth >= MIN_TAPE_WIDTH && clamped.tapeWidth <= MAX_TAPE_WIDTH);
  assert.ok(clamped.railWidth >= MIN_RAIL_WIDTH && clamped.railWidth <= MAX_RAIL_WIDTH);
  assert.ok(clamped.chartRatio * 740 >= MIN_CHART_HEIGHT);
  assert.ok((1 - clamped.chartRatio) * 740 >= MIN_TABLES_HEIGHT);
  assert.equal(clamped.bubbleHeight, MAX_BUBBLE_HEIGHT);
});

test("resizeTapeDivider widens left, narrows right, and respects chart minimum width", () => {
  const bounds = { width: 1440, height: 780, showTape: true };
  const base = defaultPaneSizes(1440);

  const wider = resizeTapeDivider(base, -80, bounds);
  assert.equal(wider.tapeWidth, base.tapeWidth + 80);
  assert.equal(wider.railWidth, base.railWidth);

  const narrower = resizeTapeDivider(base, 120, bounds);
  assert.equal(narrower.tapeWidth, MIN_TAPE_WIDTH);

  const extreme = resizeTapeDivider(base, -1000, bounds);
  assert.ok(extreme.tapeWidth <= MAX_TAPE_WIDTH);
  assert.ok(bounds.width - extreme.tapeWidth - extreme.railWidth >= MIN_CHART_WIDTH);
});

test("resizeRailDivider borrows from chart first and then gently from LiveTape when chart hits minimum", () => {
  const bounds = { width: 1440, height: 780, showTape: true };
  const base = defaultPaneSizes(1440);

  // Moderate drag left widens rail without touching LiveTape
  const moderate = resizeRailDivider(base, -60, bounds);
  assert.equal(moderate.railWidth, base.railWidth + 60);
  assert.equal(moderate.tapeWidth, base.tapeWidth);

  // Deep drag left maxes rail cleanly and shrinks LiveTape to preserve MIN_CHART_WIDTH
  const deep = resizeRailDivider(base, -400, bounds);
  assert.equal(deep.railWidth, MAX_RAIL_WIDTH);
  assert.ok(bounds.width - deep.railWidth - deep.tapeWidth >= MIN_CHART_WIDTH);
  assert.ok(deep.tapeWidth >= MIN_TAPE_WIDTH);

  // With LiveTape hidden, rail gets full remaining budget up to MAX_RAIL_WIDTH
  const noTape = resizeRailDivider(base, -500, { width: 1440, height: 780, showTape: false });
  assert.equal(noTape.railWidth, MAX_RAIL_WIDTH);
});

test("resizeChartDivider moves smoothly up/down and enforces chart & workbench minimum pixel heights", () => {
  const bounds = { width: 1440, height: 780, showTape: true };
  const base = defaultPaneSizes(1440);

  const tallerTables = resizeChartDivider(base, -156, bounds);
  assert.ok(tallerTables.chartRatio < base.chartRatio);
  assert.ok(Math.abs(tallerTables.chartRatio - 0.4) < 0.005);

  const minChart = resizeChartDivider(base, -9999, bounds);
  assert.ok(minChart.chartRatio * bounds.height >= MIN_CHART_HEIGHT - 1);

  const maxChart = resizeChartDivider(base, 9999, bounds);
  assert.ok((1 - maxChart.chartRatio) * bounds.height >= MIN_TABLES_HEIGHT - 1);
});

test("resizeBubbleDivider clamps cleanly between MIN_BUBBLE_HEIGHT and MAX_BUBBLE_HEIGHT", () => {
  const base = defaultPaneSizes(1440);
  assert.equal(resizeBubbleDivider(base, 78).bubbleHeight, 200);
  assert.equal(resizeBubbleDivider(base, -500).bubbleHeight, MIN_BUBBLE_HEIGHT);
  assert.equal(resizeBubbleDivider(base, 500).bubbleHeight, MAX_BUBBLE_HEIGHT);
});

test("parsePaneSizes recovers gracefully from partial or malformed persisted payloads", () => {
  assert.equal(parsePaneSizes(null, 1440), null);
  assert.equal(parsePaneSizes("not-json", 1440), null);

  const partial = parsePaneSizes(JSON.stringify({ tapeWidth: 340, chartRatio: "bad" }), 1440);
  assert.deepEqual(partial, {
    tapeWidth: 340,
    railWidth: DEFAULT_RAIL_WIDTH_XL,
    chartRatio: DEFAULT_CHART_RATIO,
    bubbleHeight: DEFAULT_BUBBLE_HEIGHT,
  });
});
