/** Pure desktop split-pane sizing, clamping, drag math, and storage helpers for the Blood coin terminal. */

export type PaneSizes = {
  /** Vertical LiveTape column width in pixels (when open on desktop). */
  tapeWidth: number;
  /** Right execution & Token Intel rail width in pixels. */
  railWidth: number;
  /** Chart height ratio (0..1) of the left column; remainder goes to the bottom workbench. */
  chartRatio: number;
  /** Compact Blood Bubble Map height in pixels inside TokenIntelRail. */
  bubbleHeight: number;
};

export type WorkspaceBounds = {
  /** Total desktop workspace width in pixels. */
  width: number;
  /** Total desktop workspace height in pixels. */
  height: number;
  /** Whether the middle vertical LiveTape column is currently open. */
  showTape: boolean;
};

export const PANE_STORAGE_KEY = "blood.terminal.panes.v1";

export const MIN_CHART_WIDTH = 440;
export const MIN_TAPE_WIDTH = 224;
export const MAX_TAPE_WIDTH = 460;
export const MIN_RAIL_WIDTH = 286;
export const MAX_RAIL_WIDTH = 520;

export const MIN_CHART_HEIGHT = 210;
export const MIN_TABLES_HEIGHT = 155;
export const MIN_CHART_RATIO = 0.24;
export const MAX_CHART_RATIO = 0.8;
export const EXPANDED_CHART_RATIO = 0.34;

export const MIN_BUBBLE_HEIGHT = 84;
export const MAX_BUBBLE_HEIGHT = 340;

export const DEFAULT_TAPE_WIDTH_XL = 284;
export const DEFAULT_TAPE_WIDTH_2XL = 300;
export const DEFAULT_RAIL_WIDTH_XL = 332;
export const DEFAULT_RAIL_WIDTH_2XL = 348;
export const DEFAULT_CHART_RATIO = 0.6;
export const DEFAULT_BUBBLE_HEIGHT = 122;

function clamp(n: number, lo: number, hi: number): number {
  if (!Number.isFinite(n)) return lo;
  if (hi < lo) return lo;
  return Math.min(hi, Math.max(lo, n));
}

function roundRatio(n: number): number {
  return Math.round(n * 1000) / 1000;
}

/** Responsive default pane sizes matching Blood's locked xl (1280+) and 2xl (1536+) tracks. */
export function defaultPaneSizes(viewportWidth = 1440): PaneSizes {
  const wide = viewportWidth >= 1536;
  return {
    tapeWidth: wide ? DEFAULT_TAPE_WIDTH_2XL : DEFAULT_TAPE_WIDTH_XL,
    railWidth: wide ? DEFAULT_RAIL_WIDTH_2XL : DEFAULT_RAIL_WIDTH_XL,
    chartRatio: DEFAULT_CHART_RATIO,
    bubbleHeight: DEFAULT_BUBBLE_HEIGHT,
  };
}

/** Computes exact min/max ratio bounds for the Chart <-> Workbench horizontal split. */
export function chartRatioRange(workspaceHeight: number): { min: number; max: number } {
  if (!Number.isFinite(workspaceHeight) || workspaceHeight <= 0) {
    return { min: MIN_CHART_RATIO, max: MAX_CHART_RATIO };
  }
  const minByPx = MIN_CHART_HEIGHT / workspaceHeight;
  const maxByPx = 1 - MIN_TABLES_HEIGHT / workspaceHeight;
  const min = Math.ceil(Math.max(MIN_CHART_RATIO, Math.min(0.65, minByPx)) * 1000) / 1000;
  const max = Math.floor(Math.min(MAX_CHART_RATIO, Math.max(min, maxByPx)) * 1000) / 1000;
  return { min, max: Math.max(min, max) };
}

/**
 * Clamps all four pane dimensions safely within the current desktop workspace so the Chart never collapses
 * below MIN_CHART_WIDTH / MIN_CHART_HEIGHT and the viewport never overflows horizontally.
 */
export function clampPaneSizes(sizes: PaneSizes, bounds: WorkspaceBounds): PaneSizes {
  const width = Number.isFinite(bounds.width) && bounds.width > 0 ? bounds.width : 1440;
  let tapeWidth = Math.round(clamp(sizes.tapeWidth, MIN_TAPE_WIDTH, MAX_TAPE_WIDTH));
  let railWidth = Math.round(clamp(sizes.railWidth, MIN_RAIL_WIDTH, MAX_RAIL_WIDTH));

  const maxSideBudget = Math.max(MIN_RAIL_WIDTH, width - MIN_CHART_WIDTH);

  if (bounds.showTape) {
    const minCombined = MIN_TAPE_WIDTH + MIN_RAIL_WIDTH;
    if (tapeWidth + railWidth > maxSideBudget) {
      if (maxSideBudget <= minCombined) {
        tapeWidth = MIN_TAPE_WIDTH;
        railWidth = Math.max(MIN_RAIL_WIDTH, Math.min(MAX_RAIL_WIDTH, maxSideBudget - MIN_TAPE_WIDTH));
      } else {
        const overflow = tapeWidth + railWidth - maxSideBudget;
        const tapeSlack = tapeWidth - MIN_TAPE_WIDTH;
        const railSlack = railWidth - MIN_RAIL_WIDTH;
        const totalSlack = tapeSlack + railSlack;
        if (totalSlack > 0) {
          const trimTape = Math.min(tapeSlack, Math.round((overflow * tapeSlack) / totalSlack));
          tapeWidth -= trimTape;
          railWidth = Math.max(MIN_RAIL_WIDTH, railWidth - (overflow - trimTape));
        }
      }
    }
  } else {
    railWidth = Math.round(clamp(railWidth, MIN_RAIL_WIDTH, Math.min(MAX_RAIL_WIDTH, maxSideBudget)));
  }

  const ratioBounds = chartRatioRange(bounds.height);
  const chartRatio = roundRatio(clamp(sizes.chartRatio, ratioBounds.min, ratioBounds.max));
  const bubbleHeight = Math.round(clamp(sizes.bubbleHeight, MIN_BUBBLE_HEIGHT, MAX_BUBBLE_HEIGHT));

  return { tapeWidth, railWidth, chartRatio, bubbleHeight };
}

/**
 * Resizes the Chart | LiveTape vertical divider.
 * Dragging left (deltaX < 0) widens LiveTape; dragging right (deltaX > 0) narrows LiveTape.
 */
export function resizeTapeDivider(
  start: PaneSizes,
  deltaX: number,
  bounds: WorkspaceBounds,
): PaneSizes {
  if (!bounds.showTape) return clampPaneSizes(start, bounds);
  const width = Number.isFinite(bounds.width) && bounds.width > 0 ? bounds.width : 1440;
  const maxTapeForChart = Math.max(MIN_TAPE_WIDTH, width - MIN_CHART_WIDTH - start.railWidth);
  const nextTape = Math.round(clamp(start.tapeWidth - deltaX, MIN_TAPE_WIDTH, Math.min(MAX_TAPE_WIDTH, maxTapeForChart)));
  return clampPaneSizes({ ...start, tapeWidth: nextTape }, bounds);
}

/**
 * Resizes the Left/Tape | Right Rail vertical divider.
 * Dragging left (deltaX < 0) widens Right Rail (borrowing from Chart first, then LiveTape if Chart is at minimum).
 * Dragging right (deltaX > 0) narrows Right Rail and returns space to the Chart.
 */
export function resizeRailDivider(
  start: PaneSizes,
  deltaX: number,
  bounds: WorkspaceBounds,
): PaneSizes {
  const width = Number.isFinite(bounds.width) && bounds.width > 0 ? bounds.width : 1440;
  const minTapeReserved = bounds.showTape ? MIN_TAPE_WIDTH : 0;
  const maxRailTotal = Math.max(MIN_RAIL_WIDTH, Math.min(MAX_RAIL_WIDTH, width - MIN_CHART_WIDTH - minTapeReserved));
  const nextRail = Math.round(clamp(start.railWidth - deltaX, MIN_RAIL_WIDTH, maxRailTotal));

  let nextTape = start.tapeWidth;
  if (bounds.showTape) {
    const maxTapeRemaining = Math.max(MIN_TAPE_WIDTH, width - MIN_CHART_WIDTH - nextRail);
    if (nextTape > maxTapeRemaining) {
      nextTape = Math.round(maxTapeRemaining);
    }
  }

  return clampPaneSizes({ ...start, tapeWidth: nextTape, railWidth: nextRail }, bounds);
}

/**
 * Resizes the Chart <-> Bottom Workbench horizontal divider.
 * Dragging up (deltaY < 0) shrinks Chart & expands Workbench; dragging down (deltaY > 0) expands Chart.
 */
export function resizeChartDivider(
  start: PaneSizes,
  deltaY: number,
  bounds: WorkspaceBounds,
): PaneSizes {
  const height = Number.isFinite(bounds.height) && bounds.height > 0 ? bounds.height : 780;
  const ratioBounds = chartRatioRange(height);
  const nextRatio = roundRatio(clamp(start.chartRatio + deltaY / height, ratioBounds.min, ratioBounds.max));
  return { ...start, chartRatio: nextRatio };
}

/**
 * Resizes the embedded Blood Bubble Map inside TokenIntelRail vertically.
 * Dragging down (deltaY > 0) expands the Bubble Map; dragging up (deltaY < 0) shrinks it.
 */
export function resizeBubbleDivider(start: PaneSizes, deltaY: number): PaneSizes {
  const nextBubble = Math.round(clamp(start.bubbleHeight + deltaY, MIN_BUBBLE_HEIGHT, MAX_BUBBLE_HEIGHT));
  return { ...start, bubbleHeight: nextBubble };
}

/** True when all four pane values match the default desktop layout within rounding tolerance. */
export function isDefaultPaneSizes(sizes: PaneSizes, viewportWidth = 1440): boolean {
  const base = defaultPaneSizes(viewportWidth);
  return (
    Math.abs(sizes.tapeWidth - base.tapeWidth) <= 1 &&
    Math.abs(sizes.railWidth - base.railWidth) <= 1 &&
    Math.abs(sizes.chartRatio - base.chartRatio) <= 0.005 &&
    Math.abs(sizes.bubbleHeight - base.bubbleHeight) <= 1
  );
}

/** Safely parses a persisted JSON string into PaneSizes, falling back per field to defaults. */
export function parsePaneSizes(raw: string | null, viewportWidth = 1440): PaneSizes | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<Record<keyof PaneSizes, unknown>>;
    if (!parsed || typeof parsed !== "object") return null;
    const base = defaultPaneSizes(viewportWidth);
    const num = (v: unknown, fallback: number) => (typeof v === "number" && Number.isFinite(v) ? v : fallback);
    return {
      tapeWidth: num(parsed.tapeWidth, base.tapeWidth),
      railWidth: num(parsed.railWidth, base.railWidth),
      chartRatio: num(parsed.chartRatio, base.chartRatio),
      bubbleHeight: num(parsed.bubbleHeight, base.bubbleHeight),
    };
  } catch {
    return null;
  }
}

export function loadPaneSizes(viewportWidth = 1440): PaneSizes | null {
  if (typeof window === "undefined") return null;
  try {
    return parsePaneSizes(window.localStorage.getItem(PANE_STORAGE_KEY), viewportWidth);
  } catch {
    return null;
  }
}

export function savePaneSizes(sizes: PaneSizes): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(PANE_STORAGE_KEY, JSON.stringify(sizes));
  } catch {
    // Ignore storage quota or private-browsing failures.
  }
}

export function clearPaneSizes(): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.removeItem(PANE_STORAGE_KEY);
  } catch {
    // Ignore storage access failures.
  }
}
