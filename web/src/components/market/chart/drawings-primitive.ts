import type {
  IChartApiBase,
  IPrimitivePaneRenderer,
  IPrimitivePaneView,
  ISeriesApi,
  ISeriesPrimitive,
  Logical,
  PrimitiveHoveredItem,
  PrimitivePaneViewZOrder,
  SeriesAttachedParameter,
  SeriesType,
  Time,
  UTCTimestamp,
} from "lightweight-charts";
import { dollars, price as formatUnitPrice } from "@/lib/money";

export type DrawTool = "cursor" | "trend" | "hline" | "fib" | "measure" | "box" | "alert";

export type AnchorPoint = {
  /** Unix timestamp in seconds (unshifted). */
  time: number;
  /** Value in the active chart Y-axis unit (USD MC, Price, SOL MC, etc.). */
  price: number;
};

export type DrawingObject = {
  id: string;
  kind: Exclude<DrawTool, "cursor">;
  points: AnchorPoint[];
  /** Optional custom accent color override. */
  color?: string;
  /** For price alerts: direction of crossing to trigger and triggered flag. */
  direction?: "above" | "below";
  triggered?: boolean;
};

export type TimeContext = {
  firstTime: number;
  lastTime: number;
  stepSec: number;
  count: number;
  /** Optional sorted candle timestamps (unshifted Unix seconds) for exact gap interpolation. */
  times?: readonly number[];
};

const STORAGE_PREFIX = "blood:chart:drawings";
const MAX_STORED_DRAWINGS = 200;
const HIT_TOLERANCE_PX = 8;
const HANDLE_RADIUS = 4;

const VALID_KINDS = new Set<DrawingObject["kind"]>([
  "trend",
  "hline",
  "fib",
  "measure",
  "box",
  "alert",
]);

const FIB_LEVELS = [0, 0.236, 0.382, 0.5, 0.618, 0.786, 1] as const;

const FIB_BAND_FILLS = [
  "rgba(227, 36, 51, 0.055)",   // 0 -> 0.236
  "rgba(245, 158, 11, 0.055)",  // 0.236 -> 0.382
  "rgba(70, 201, 136, 0.055)",  // 0.382 -> 0.5
  "rgba(245, 158, 11, 0.085)",  // 0.5 -> 0.618 (golden zone)
  "rgba(70, 201, 136, 0.055)",  // 0.618 -> 0.786
  "rgba(227, 36, 51, 0.055)",   // 0.786 -> 1
] as const;

const COLORS = {
  obsidian: "#0d0d0e",
  badgeBg: "#19191d",
  bone: "#f7f4f3",
  boneMuted: "rgba(247, 244, 243, 0.68)",
  hlineDefault: "rgba(247, 244, 243, 0.72)",
  crimson: "#e32433",
  crimsonDown: "#ef4444",
  crimsonFill: "rgba(227, 36, 51, 0.16)",
  crimsonCalloutBg: "rgba(38, 13, 16, 0.94)",
  emerald: "#46c988",
  emeraldFill: "rgba(70, 201, 136, 0.14)",
  emeraldCalloutBg: "rgba(13, 33, 24, 0.94)",
  amber: "#f59e0b",
  amberFill: "rgba(245, 158, 11, 0.11)",
  amberBorder: "rgba(245, 158, 11, 0.65)",
  amberBadgeBg: "rgba(28, 22, 12, 0.94)",
  hitBadgeBg: "rgba(13, 29, 21, 0.94)",
} as const;

const FALLBACK_MONO = 'ui-monospace, "SFMono-Regular", Menlo, Monaco, Consolas, monospace';

type ScreenPoint = { x: number; y: number };
type Rect = { x: number; y: number; w: number; h: number };
type HitCandidate = { id: string; distance: number; priority: number };

let cachedMonoFont: string | null = null;

function resolveMonoFont(): string {
  if (cachedMonoFont) return cachedMonoFont;
  if (typeof document !== "undefined" && typeof getComputedStyle === "function") {
    const cssVar = getComputedStyle(document.documentElement).getPropertyValue("--font-bytes").trim();
    if (cssVar) {
      cachedMonoFont = `${cssVar}, ${FALLBACK_MONO}`;
      return cachedMonoFont;
    }
  }
  return FALLBACK_MONO;
}

function defaultFormatter(value: number): string {
  if (!Number.isFinite(value)) return "-";
  const abs = Math.abs(value);
  if (abs >= 1_000) return dollars(value);
  return formatUnitPrice(value, "$");
}

function minPointsFor(kind: DrawingObject["kind"]): number {
  return kind === "hline" || kind === "alert" ? 1 : 2;
}

function storageKey(mint: string, scopeKey: string): string {
  return `${STORAGE_PREFIX}:${mint}:${scopeKey}`;
}

function isValidAnchor(raw: unknown): raw is AnchorPoint {
  if (!raw || typeof raw !== "object") return false;
  const candidate = raw as Record<string, unknown>;
  return (
    typeof candidate.time === "number" &&
    Number.isFinite(candidate.time) &&
    candidate.time >= 0 &&
    typeof candidate.price === "number" &&
    Number.isFinite(candidate.price)
  );
}

function sanitizeDrawing(raw: unknown): DrawingObject | null {
  if (!raw || typeof raw !== "object") return null;
  const candidate = raw as Record<string, unknown>;
  if (typeof candidate.id !== "string" || !candidate.id.trim()) return null;
  if (typeof candidate.kind !== "string" || !VALID_KINDS.has(candidate.kind as DrawingObject["kind"])) return null;
  const kind = candidate.kind as DrawingObject["kind"];
  if (!Array.isArray(candidate.points)) return null;
  const points = candidate.points.filter(isValidAnchor).map((pt) => ({ time: pt.time, price: pt.price }));
  if (points.length < minPointsFor(kind)) return null;

  const out: DrawingObject = { id: candidate.id, kind, points };
  if (typeof candidate.color === "string" && candidate.color.trim()) out.color = candidate.color.trim();
  if (candidate.direction === "above" || candidate.direction === "below") out.direction = candidate.direction;
  if (typeof candidate.triggered === "boolean") out.triggered = candidate.triggered;
  return out;
}

/** LocalStorage persistence per mint + chart mode (`what:unit`) so MC and Price drawings never collide. */
export function loadDrawings(mint: string, scopeKey: string): DrawingObject[] {
  if (!mint || !scopeKey || typeof localStorage === "undefined") return [];
  try {
    const raw = localStorage.getItem(storageKey(mint, scopeKey));
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const items: DrawingObject[] = [];
    for (const entry of parsed) {
      const clean = sanitizeDrawing(entry);
      if (clean) items.push(clean);
      if (items.length >= MAX_STORED_DRAWINGS) break;
    }
    return items;
  } catch {
    return [];
  }
}

/** Saves drawings per mint + chart mode (`what:unit`) into localStorage. */
export function saveDrawings(mint: string, scopeKey: string, items: readonly DrawingObject[]): void {
  if (!mint || !scopeKey || typeof localStorage === "undefined") return;
  try {
    const key = storageKey(mint, scopeKey);
    const cleaned: DrawingObject[] = [];
    for (const item of items) {
      const valid = sanitizeDrawing(item);
      if (valid) cleaned.push(valid);
      if (cleaned.length >= MAX_STORED_DRAWINGS) break;
    }
    if (cleaned.length === 0) {
      localStorage.removeItem(key);
    } else {
      localStorage.setItem(key, JSON.stringify(cleaned));
    }
  } catch {
    // Ignore storage quota or private-mode failures.
  }
}

function clamp(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value;
}

function snapHalf(coord: number): number {
  return Math.round(coord) + 0.5;
}

function withAlpha(color: string, alpha: number, fallback: string): string {
  const trimmed = color.trim();
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(trimmed);
  if (hex) {
    const raw = hex[1];
    const r = raw.length === 3 ? parseInt(raw[0] + raw[0], 16) : parseInt(raw.slice(0, 2), 16);
    const g = raw.length === 3 ? parseInt(raw[1] + raw[1], 16) : parseInt(raw.slice(2, 4), 16);
    const b = raw.length === 3 ? parseInt(raw[2] + raw[2], 16) : parseInt(raw.slice(4, 6), 16);
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  }
  const rgb = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*[\d.]+)?\s*\)$/i.exec(trimmed);
  if (rgb) {
    return `rgba(${rgb[1]}, ${rgb[2]}, ${rgb[3]}, ${alpha})`;
  }
  return fallback;
}

function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "0s";
  const total = Math.round(seconds);
  if (total < 60) return `${total}s`;
  if (total < 3600) {
    const mins = Math.floor(total / 60);
    const remSec = total % 60;
    return remSec > 0 && mins < 10 ? `${mins}m ${remSec}s` : `${mins}m`;
  }
  if (total < 86400) {
    const hours = Math.floor(total / 3600);
    const remMin = Math.floor((total % 3600) / 60);
    return remMin > 0 && hours < 12 ? `${hours}h ${remMin}m` : `${hours}h`;
  }
  const days = Math.floor(total / 86400);
  const remHours = Math.floor((total % 86400) / 3600);
  return remHours > 0 && days < 14 ? `${days}d ${remHours}h` : `${days}d`;
}

function formatSignedPercent(pct: number): string {
  if (!Number.isFinite(pct)) return "0.0%";
  const abs = Math.abs(pct);
  const sign = pct > 1e-6 ? "+" : pct < -1e-6 ? "-" : "";
  if (abs >= 1000) return `${sign}${Math.round(abs).toLocaleString("en-US")}%`;
  if (abs >= 10) return `${sign}${abs.toFixed(1)}%`;
  return `${sign}${abs.toFixed(2)}%`;
}

function formatFibRatio(level: number): string {
  if (level === 0) return "0";
  if (level === 1) return "1";
  return String(level);
}

function roundRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  radius: number,
): void {
  const r = Math.max(0, Math.min(radius, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.arcTo(x + w, y, x + w, y + r, r);
  ctx.lineTo(x + w, y + h - r);
  ctx.arcTo(x + w, y + h, x + w - r, y + h, r);
  ctx.lineTo(x + r, y + h);
  ctx.arcTo(x, y + h, x, y + h - r, r);
  ctx.lineTo(x, y + r);
  ctx.arcTo(x, y, x + r, y, r);
  ctx.closePath();
}

/** Liang-Barsky segment clipping to prevent extreme off-screen coordinates from distorting canvas strokes. */
function clipSegment(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  minX: number,
  minY: number,
  maxX: number,
  maxY: number,
): [number, number, number, number] | null {
  const dx = x2 - x1;
  const dy = y2 - y1;
  let t0 = 0;
  let t1 = 1;

  const checks: [number, number][] = [
    [-dx, x1 - minX],
    [dx, maxX - x1],
    [-dy, y1 - minY],
    [dy, maxY - y1],
  ];

  for (const [p, q] of checks) {
    if (p === 0) {
      if (q < 0) return null;
    } else {
      const r = q / p;
      if (p < 0) {
        if (r > t1) return null;
        if (r > t0) t0 = r;
      } else {
        if (r < t0) return null;
        if (r < t1) t1 = r;
      }
    }
  }

  return [x1 + t0 * dx, y1 + t0 * dy, x1 + t1 * dx, y1 + t1 * dy];
}

function pointToSegmentDistance(
  px: number,
  py: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
): number {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  if (lenSq <= 1e-6) return Math.hypot(px - x1, py - y1);
  const t = clamp(((px - x1) * dx + (py - y1) * dy) / lenSq, 0, 1);
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

function pointInRect(px: number, py: number, rect: Rect): boolean {
  return px >= rect.x && px <= rect.x + rect.w && py >= rect.y && py <= rect.y + rect.h;
}

function drawHandle(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  strokeColor: string,
  selected: boolean,
): void {
  ctx.save();
  ctx.setLineDash([]);
  ctx.beginPath();
  ctx.arc(x, y, HANDLE_RADIUS, 0, Math.PI * 2);
  ctx.fillStyle = COLORS.obsidian;
  ctx.fill();
  ctx.lineWidth = selected ? 1.8 : 1.5;
  ctx.strokeStyle = strokeColor;
  ctx.stroke();

  if (selected) {
    ctx.beginPath();
    ctx.arc(x, y, 1.35, 0, Math.PI * 2);
    ctx.fillStyle = strokeColor;
    ctx.fill();
  }
  ctx.restore();
}

function drawBellGlyph(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  color: string,
  triggered: boolean,
): void {
  ctx.save();
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";

  if (triggered) {
    // Crisp solid check-bell icon when triggered
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(cx - 3.4, cy + 0.2);
    ctx.lineTo(cx - 1.0, cy + 2.6);
    ctx.lineTo(cx + 3.6, cy - 2.6);
    ctx.stroke();
    ctx.restore();
    return;
  }

  // Crisp 9x10 vector bell silhouette
  ctx.lineWidth = 1.2;
  ctx.beginPath();
  // Top loop
  ctx.moveTo(cx, cy - 4.4);
  ctx.lineTo(cx, cy - 3.3);
  ctx.stroke();

  ctx.beginPath();
  // Dome & flared skirt
  ctx.moveTo(cx - 3.4, cy + 1.9);
  ctx.lineTo(cx - 2.6, cy + 0.9);
  ctx.lineTo(cx - 2.6, cy - 0.8);
  ctx.arc(cx, cy - 0.8, 2.6, Math.PI, 0, false);
  ctx.lineTo(cx + 2.6, cy + 0.9);
  ctx.lineTo(cx + 3.4, cy + 1.9);
  ctx.closePath();
  ctx.stroke();

  // Clapper dot
  ctx.beginPath();
  ctx.arc(cx, cy + 3.3, 1.0, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
}

function drawArrowHead(
  ctx: CanvasRenderingContext2D,
  tipX: number,
  tipY: number,
  angle: number,
  size: number,
  color: string,
): void {
  const spread = Math.PI / 6;
  ctx.save();
  ctx.beginPath();
  ctx.moveTo(tipX, tipY);
  ctx.lineTo(tipX - size * Math.cos(angle - spread), tipY - size * Math.sin(angle - spread));
  ctx.moveTo(tipX, tipY);
  ctx.lineTo(tipX - size * Math.cos(angle + spread), tipY - size * Math.sin(angle + spread));
  ctx.strokeStyle = color;
  ctx.lineWidth = 1.3;
  ctx.lineCap = "round";
  ctx.stroke();
  ctx.restore();
}

function fibStrokeStyle(level: number, selected: boolean, customColor?: string): { color: string; width: number } {
  if (customColor) {
    const alpha = level === 0 || level === 1 || level === 0.618 ? (selected ? 0.95 : 0.8) : selected ? 0.72 : 0.52;
    return { color: withAlpha(customColor, alpha, customColor), width: level === 0.618 ? 1.25 : 1 };
  }
  if (level === 0 || level === 1) {
    return { color: selected ? COLORS.bone : "rgba(247, 244, 243, 0.58)", width: selected ? 1.35 : 1.1 };
  }
  if (level === 0.618) {
    return { color: selected ? "#fbbf24" : "rgba(245, 158, 11, 0.86)", width: selected ? 1.4 : 1.2 };
  }
  if (level === 0.5) {
    return { color: selected ? "#6ee7b7" : "rgba(70, 201, 136, 0.74)", width: selected ? 1.3 : 1.1 };
  }
  if (level === 0.382) {
    return { color: selected ? "rgba(245, 158, 11, 0.82)" : "rgba(245, 158, 11, 0.56)", width: 1 };
  }
  return { color: selected ? "rgba(247, 244, 243, 0.62)" : "rgba(247, 244, 243, 0.42)", width: 1 };
}

function fibLabelColor(level: number, customColor?: string): string {
  if (customColor) return withAlpha(customColor, 0.92, COLORS.bone);
  if (level === 0.618) return "#fbbf24";
  if (level === 0.5) return COLORS.emerald;
  if (level === 0 || level === 1) return COLORS.bone;
  return "rgba(247, 244, 243, 0.76)";
}

/**
 * Interactive chart drawing & price alert series primitive.
 * Renders trend lines, horizontal rays, Fibonacci retracements, price/MC range rulers,
 * supply/demand zone boxes, and price alert lines directly on the chart canvas.
 */
export class DrawingsPrimitive implements ISeriesPrimitive<Time> {
  private chart: IChartApiBase<Time> | null = null;
  private series: ISeriesApi<SeriesType, Time> | null = null;
  private requestUpdateFn: () => void = () => {};

  private items: readonly DrawingObject[] = [];
  private draft: DrawingObject | null = null;
  private hidden = false;
  private shiftSec = 0;
  private selectedId: string | null = null;
  private formatter: (price: number) => string = defaultFormatter;
  private timeCtx: TimeContext | null = null;

  private lastPaneWidth = 0;
  private readonly calloutRects = new Map<string, Rect>();
  private readonly alertBadgeRects = new Map<string, Rect>();
  private readonly hlineBadgeRects = new Map<string, Rect>();
  private readonly views: readonly IPrimitivePaneView[];

  constructor() {
    const renderer: IPrimitivePaneRenderer = {
      draw: (target) => {
        target.useMediaCoordinateSpace(({ context, mediaSize }) => {
          this.render(context, mediaSize.width, mediaSize.height);
        });
      },
    };

    const view: IPrimitivePaneView = {
      zOrder: (): PrimitivePaneViewZOrder => "top",
      renderer: () => renderer,
    };

    this.views = [view];
  }

  attached(param: SeriesAttachedParameter<Time>): void {
    this.chart = param.chart;
    this.series = param.series;
    this.requestUpdateFn = param.requestUpdate;
    this.requestUpdateFn();
  }

  detached(): void {
    this.chart = null;
    this.series = null;
    this.requestUpdateFn = () => {};
    this.calloutRects.clear();
    this.alertBadgeRects.clear();
    this.hlineBadgeRects.clear();
  }

  paneViews(): readonly IPrimitivePaneView[] {
    return this.views;
  }

  updateAllViews(): void {
    // Geometry is projected dynamically against the live scales on every draw frame.
  }

  setDrawings(items: readonly DrawingObject[], hidden: boolean, shiftSec: number): void {
    this.items = items;
    this.hidden = hidden;
    if (Number.isFinite(shiftSec)) this.shiftSec = shiftSec;
    this.requestUpdateFn();
  }

  setDraft(draft: DrawingObject | null, shiftSec: number): void {
    this.draft = draft;
    if (Number.isFinite(shiftSec)) this.shiftSec = shiftSec;
    this.requestUpdateFn();
  }

  setSelected(id: string | null): void {
    if (this.selectedId === id) return;
    this.selectedId = id;
    this.requestUpdateFn();
  }

  setFormatter(fn: (price: number) => string): void {
    this.formatter = fn;
    this.requestUpdateFn();
  }

  setTimeContext(ctx: TimeContext | null): void {
    this.timeCtx = ctx;
    this.requestUpdateFn();
  }

  /** Convenience alias for `setTimeContext` when passing individual bounds arguments. */
  setTimeBounds(firstTime: number, lastTime: number, stepSec: number, count: number): void {
    if (count > 0 && stepSec > 0 && Number.isFinite(firstTime) && Number.isFinite(lastTime)) {
      this.setTimeContext({ firstTime, lastTime, stepSec, count });
    } else {
      this.setTimeContext(null);
    }
  }

  /**
   * Standard `ISeriesPrimitive` hit test invoked by lightweight-charts on pointer hover/click.
   * Returns a `PrimitiveHoveredItem` whose `externalId` is the matched drawing ID, or `null`.
   */
  hitTest(x: number, y: number): PrimitiveHoveredItem | null {
    const hit = this.findHit(x, y);
    if (!hit) return null;
    return {
      externalId: hit.id,
      zOrder: "top",
      cursorStyle: "pointer",
      distance: hit.distance,
      hitTestPriority: hit.priority,
      itemType: "primitive",
    };
  }

  /** Direct drawing hit test returning the topmost matched drawing ID, or `null`. */
  hitTestDrawing(x: number, y: number): string | null {
    return this.findHit(x, y)?.id ?? null;
  }

  private findHit(x: number, y: number): HitCandidate | null {
    if (this.hidden || !this.chart || !this.series || !this.items.length) return null;
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;

    const width = this.paneWidth();
    let best: HitCandidate | null = null;

    for (let i = this.items.length - 1; i >= 0; i--) {
      const item = this.items[i];
      const candidate = this.hitTestItem(item, x, y, width);
      if (!candidate) continue;
      if (
        !best ||
        candidate.priority > best.priority ||
        (candidate.priority === best.priority && candidate.distance < best.distance)
      ) {
        best = candidate;
      }
    }

    return best;
  }

  private hitTestItem(item: DrawingObject, x: number, y: number, paneWidth: number): HitCandidate | null {
    if (item.kind === "hline") {
      const p1 = item.points[0];
      if (!p1) return null;
      const badge = this.hlineBadgeRects.get(item.id);
      if (badge && pointInRect(x, y, badge)) {
        return { id: item.id, distance: 0, priority: 2 };
      }
      const py = this.priceToY(p1.price);
      if (py === null) return null;
      const dist = Math.abs(y - py);
      if (dist <= HIT_TOLERANCE_PX) return { id: item.id, distance: dist, priority: 1 };
      return null;
    }

    if (item.kind === "alert") {
      const p1 = item.points[0];
      if (!p1) return null;
      const badge = this.alertBadgeRects.get(item.id);
      if (badge && pointInRect(x, y, badge)) {
        return { id: item.id, distance: 0, priority: 2 };
      }
      const py = this.priceToY(p1.price);
      if (py === null) return null;
      const dist = Math.abs(y - py);
      if (dist <= HIT_TOLERANCE_PX) return { id: item.id, distance: dist, priority: 1 };
      return null;
    }

    if (item.points.length < 2) return null;
    const a = this.anchorToPoint(item.points[0]);
    const b = this.anchorToPoint(item.points[1]);
    if (!a || !b) return null;

    if (item.kind === "trend") {
      const dStart = Math.hypot(x - a.x, y - a.y);
      const dEnd = Math.hypot(x - b.x, y - b.y);
      const handleDist = Math.min(dStart, dEnd);
      if (handleDist <= HIT_TOLERANCE_PX) {
        return { id: item.id, distance: handleDist, priority: 2 };
      }
      const dist = pointToSegmentDistance(x, y, a.x, a.y, b.x, b.y);
      if (dist <= HIT_TOLERANCE_PX) return { id: item.id, distance: dist, priority: 1 };
      return null;
    }

    if (item.kind === "fib") {
      const [leftX, rightX] = this.resolveFibHorizontalSpan(a.x, b.x, paneWidth);
      const [p1, p2] = item.points;
      let minDist = Infinity;
      for (const level of FIB_LEVELS) {
        const levelPrice = p2.price + (p1.price - p2.price) * level;
        const ly = this.priceToY(levelPrice);
        if (ly === null) continue;
        const d = pointToSegmentDistance(x, y, leftX, ly, rightX, ly);
        if (d < minDist) minDist = d;
      }
      if (minDist <= HIT_TOLERANCE_PX) return { id: item.id, distance: minDist, priority: 1 };
      return null;
    }

    // `box` and `measure`
    if (item.kind === "measure") {
      const callout = this.calloutRects.get(item.id);
      if (callout && pointInRect(x, y, callout)) {
        return { id: item.id, distance: 0, priority: 2 };
      }
    }

    const left = Math.min(a.x, b.x);
    const right = Math.max(a.x, b.x);
    const top = Math.min(a.y, b.y);
    const bottom = Math.max(a.y, b.y);

    const borderDist = Math.min(
      pointToSegmentDistance(x, y, left, top, right, top),
      pointToSegmentDistance(x, y, right, top, right, bottom),
      pointToSegmentDistance(x, y, right, bottom, left, bottom),
      pointToSegmentDistance(x, y, left, bottom, left, top),
    );
    if (borderDist <= HIT_TOLERANCE_PX) {
      return { id: item.id, distance: borderDist, priority: 1 };
    }
    if (x >= left && x <= right && y >= top && y <= bottom) {
      return { id: item.id, distance: 0, priority: 0 };
    }
    return null;
  }

  private paneWidth(): number {
    if (this.lastPaneWidth > 0) return this.lastPaneWidth;
    if (!this.chart) return 0;
    const width = this.chart.timeScale().width();
    return Number.isFinite(width) && width > 0 ? width : 0;
  }

  private priceToY(price: number): number | null {
    if (!this.series || !Number.isFinite(price)) return null;
    const coord = this.series.priceToCoordinate(price);
    return coord === null || !Number.isFinite(coord) ? null : (coord as number);
  }

  private barTimeAt(index: number): number | null {
    if (!this.series || index < 0) return null;
    const item = this.series.dataByIndex(index);
    if (!item || typeof item.time !== "number" || !Number.isFinite(item.time)) return null;
    return item.time;
  }

  /**
   * Projects an unshifted Unix timestamp (seconds) onto pane X coordinates.
   * Falls back cleanly onto the logical time scale when timestamps lie in candle gaps,
   * off-screen history, or future right margin space.
   */
  private timeToX(unshiftedTimeSec: number): number | null {
    if (!this.chart || !Number.isFinite(unshiftedTimeSec)) return null;
    const scale = this.chart.timeScale();
    const shifted = unshiftedTimeSec + this.shiftSec;

    const direct = scale.timeToCoordinate(shifted as UTCTimestamp);
    if (direct !== null && Number.isFinite(direct)) return direct as number;

    const logical = this.timeToLogicalFallback(unshiftedTimeSec, shifted);
    if (logical === null || !Number.isFinite(logical)) return null;

    const coord = scale.logicalToCoordinate(logical as Logical);
    return coord === null || !Number.isFinite(coord) ? null : (coord as number);
  }

  private timeToLogicalFallback(unshiftedSec: number, shiftedSec: number): number | null {
    const ctx = this.timeCtx;

    // 1. Exact candle timestamp array if provided.
    if (ctx?.times && ctx.times.length > 0 && ctx.stepSec > 0) {
      const times = ctx.times;
      const n = times.length;
      if (unshiftedSec <= times[0]) {
        return (unshiftedSec - times[0]) / ctx.stepSec;
      }
      if (unshiftedSec >= times[n - 1]) {
        return n - 1 + (unshiftedSec - times[n - 1]) / ctx.stepSec;
      }
      let lo = 0;
      let hi = n - 1;
      while (lo + 1 < hi) {
        const mid = (lo + hi) >> 1;
        if (times[mid] <= unshiftedSec) lo = mid;
        else hi = mid;
      }
      const span = times[hi] - times[lo];
      return span > 0 ? lo + (unshiftedSec - times[lo]) / span : lo;
    }

    // 2. TimeContext bounds + O(log N) lookup via series.dataByIndex for interior gaps.
    if (ctx && ctx.count > 0 && ctx.stepSec > 0) {
      if (ctx.count === 1 || ctx.lastTime <= ctx.firstTime) {
        return (unshiftedSec - ctx.firstTime) / ctx.stepSec;
      }
      if (unshiftedSec <= ctx.firstTime) {
        return (unshiftedSec - ctx.firstTime) / ctx.stepSec;
      }
      if (unshiftedSec >= ctx.lastTime) {
        return ctx.count - 1 + (unshiftedSec - ctx.lastTime) / ctx.stepSec;
      }

      // Interior timestamp (between sparse candles or from another timeframe): binary search series bars.
      const tFirst = this.barTimeAt(0);
      const tLast = this.barTimeAt(ctx.count - 1);
      if (tFirst !== null && tLast !== null && tLast > tFirst) {
        if (shiftedSec <= tFirst) return (shiftedSec - tFirst) / ctx.stepSec;
        if (shiftedSec >= tLast) return ctx.count - 1 + (shiftedSec - tLast) / ctx.stepSec;

        let lo = 0;
        let hi = ctx.count - 1;
        let tLo = tFirst;
        let tHi = tLast;
        while (lo + 1 < hi) {
          const mid = (lo + hi) >> 1;
          const tMid = this.barTimeAt(mid);
          if (tMid === null) break;
          if (tMid <= shiftedSec) {
            lo = mid;
            tLo = tMid;
          } else {
            hi = mid;
            tHi = tMid;
          }
        }
        if (hi === lo + 1 && tHi > tLo) {
          return lo + (shiftedSec - tLo) / (tHi - tLo);
        }
      }

      // Smooth linear fallback between firstTime and lastTime.
      return ((unshiftedSec - ctx.firstTime) / (ctx.lastTime - ctx.firstTime)) * (ctx.count - 1);
    }

    // 3. Last-resort extrapolation from currently visible series bars if setTimeContext was not called.
    if (!this.chart) return null;
    const range = this.chart.timeScale().getVisibleLogicalRange();
    if (!range) return null;
    const fromIdx = Math.max(0, Math.floor(range.from));
    const toIdx = Math.max(fromIdx + 1, Math.ceil(range.to));
    const tA = this.barTimeAt(fromIdx);
    const tB = this.barTimeAt(toIdx);
    if (tA !== null && tB !== null && tB > tA) {
      return fromIdx + ((shiftedSec - tA) / (tB - tA)) * (toIdx - fromIdx);
    }
    return null;
  }

  private anchorToPoint(anchor: AnchorPoint): ScreenPoint | null {
    const x = this.timeToX(anchor.time);
    const y = this.priceToY(anchor.price);
    if (x === null || y === null) return null;
    return { x, y };
  }

  private resolveFibHorizontalSpan(x1: number, x2: number, width: number): [number, number] {
    const left = Math.min(x1, x2);
    const right = Math.max(x1, x2);
    if (right - left >= 4) return [left, right];
    if (left < width - 72) return [Math.max(0, left), Math.max(left + 140, width - 8)];
    return [8, Math.max(8, width - 8)];
  }

  private formatPrice(value: number): string {
    try {
      return this.formatter(value);
    } catch {
      return defaultFormatter(value);
    }
  }

  private render(ctx: CanvasRenderingContext2D, width: number, height: number): void {
    this.lastPaneWidth = width;
    this.calloutRects.clear();
    this.alertBadgeRects.clear();
    this.hlineBadgeRects.clear();

    if (width <= 0 || height <= 0 || !this.chart || !this.series) return;

    const mono = resolveMonoFont();

    if (!this.hidden) {
      for (const item of this.items) {
        const selected = item.id === this.selectedId;
        this.renderItem(ctx, item, selected, false, width, height, mono);
      }
    }

    if (this.draft) {
      this.renderItem(ctx, this.draft, false, true, width, height, mono);
    }
  }

  private renderItem(
    ctx: CanvasRenderingContext2D,
    item: DrawingObject,
    selected: boolean,
    isDraft: boolean,
    width: number,
    height: number,
    mono: string,
  ): void {
    switch (item.kind) {
      case "trend":
        this.drawTrend(ctx, item, selected, isDraft, width, height);
        break;
      case "hline":
        this.drawHLine(ctx, item, selected, isDraft, width, height, mono);
        break;
      case "fib":
        this.drawFib(ctx, item, selected, isDraft, width, height, mono);
        break;
      case "measure":
        this.drawMeasure(ctx, item, selected, isDraft, width, height, mono);
        break;
      case "box":
        this.drawBox(ctx, item, selected, isDraft, width, height);
        break;
      case "alert":
        this.drawAlert(ctx, item, selected, isDraft, width, height, mono);
        break;
    }
  }

  private drawTrend(
    ctx: CanvasRenderingContext2D,
    item: DrawingObject,
    selected: boolean,
    isDraft: boolean,
    width: number,
    height: number,
  ): void {
    const p1 = item.points[0] ? this.anchorToPoint(item.points[0]) : null;
    if (!p1) return;
    const stroke = selected ? COLORS.bone : (item.color ?? COLORS.crimson);

    if (item.points.length < 2) {
      drawHandle(ctx, p1.x, p1.y, stroke, selected);
      return;
    }

    const p2 = this.anchorToPoint(item.points[1]);
    if (!p2) return;

    const clipped = clipSegment(p1.x, p1.y, p2.x, p2.y, -40, -40, width + 40, height + 40);

    ctx.save();
    if (clipped) {
      const [cx1, cy1, cx2, cy2] = clipped;
      ctx.lineCap = "round";
      ctx.setLineDash([]);

      if (selected) {
        ctx.beginPath();
        ctx.moveTo(cx1, cy1);
        ctx.lineTo(cx2, cy2);
        ctx.strokeStyle = "rgba(247, 244, 243, 0.16)";
        ctx.lineWidth = 5;
        ctx.stroke();
      }

      ctx.beginPath();
      ctx.moveTo(cx1, cy1);
      ctx.lineTo(cx2, cy2);
      ctx.strokeStyle = stroke;
      ctx.lineWidth = selected ? 2 : 1.6;
      ctx.globalAlpha = isDraft ? 0.92 : 1;
      ctx.stroke();
    }
    ctx.restore();

    if (selected || isDraft) {
      if (p1.x >= -12 && p1.x <= width + 12 && p1.y >= -12 && p1.y <= height + 12) {
        drawHandle(ctx, p1.x, p1.y, stroke, selected);
      }
      if (p2.x >= -12 && p2.x <= width + 12 && p2.y >= -12 && p2.y <= height + 12) {
        drawHandle(ctx, p2.x, p2.y, stroke, selected);
      }
    }
  }

  private drawHLine(
    ctx: CanvasRenderingContext2D,
    item: DrawingObject,
    selected: boolean,
    isDraft: boolean,
    width: number,
    height: number,
    mono: string,
  ): void {
    const p1 = item.points[0];
    if (!p1) return;
    const rawY = this.priceToY(p1.price);
    if (rawY === null || rawY < -28 || rawY > height + 28) return;

    const sy = snapHalf(rawY);
    const stroke = selected ? COLORS.bone : (item.color ?? COLORS.hlineDefault);
    const badgeBorder = selected ? COLORS.bone : (item.color ?? COLORS.bone);

    ctx.save();
    ctx.globalAlpha = isDraft ? 0.9 : 1;

    // Full-width dashed horizontal ray
    ctx.beginPath();
    ctx.moveTo(0, sy);
    ctx.lineTo(width, sy);
    ctx.strokeStyle = stroke;
    ctx.lineWidth = selected ? 1.6 : 1.25;
    ctx.setLineDash([5, 4]);
    ctx.stroke();

    // Right-edge opaque dark price badge
    const label = this.formatPrice(p1.price);
    ctx.setLineDash([]);
    ctx.font = `600 10.5px ${mono}`;
    const textW = Math.ceil(ctx.measureText(label).width);
    const padX = 6;
    const badgeW = textW + padX * 2;
    const badgeH = 18;
    const badgeX = Math.max(4, Math.round(width - badgeW - 6));
    const badgeY = Math.round(clamp(rawY - badgeH / 2, 3, Math.max(3, height - badgeH - 3)));

    if (!isDraft) {
      this.hlineBadgeRects.set(item.id, { x: badgeX, y: badgeY, w: badgeW, h: badgeH });
    }

    roundRectPath(ctx, badgeX + 0.5, badgeY + 0.5, badgeW - 1, badgeH - 1, 3);
    ctx.fillStyle = COLORS.badgeBg;
    ctx.fill();
    ctx.lineWidth = selected ? 1.35 : 1;
    ctx.strokeStyle = badgeBorder;
    ctx.stroke();

    ctx.fillStyle = COLORS.bone;
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    ctx.fillText(label, badgeX + padX, badgeY + badgeH / 2 + 0.5);
    ctx.restore();

    if (selected) {
      const anchorX = this.timeToX(p1.time);
      const hx = anchorX !== null && anchorX >= 10 && anchorX <= badgeX - 10 ? anchorX : Math.min(width * 0.5, badgeX - 18);
      if (hx > 8) drawHandle(ctx, hx, rawY, COLORS.bone, true);
    }
  }

  private drawFib(
    ctx: CanvasRenderingContext2D,
    item: DrawingObject,
    selected: boolean,
    isDraft: boolean,
    width: number,
    height: number,
    mono: string,
  ): void {
    const p1 = item.points[0] ? this.anchorToPoint(item.points[0]) : null;
    if (!p1) return;
    if (item.points.length < 2) {
      drawHandle(ctx, p1.x, p1.y, item.color ?? COLORS.amber, selected);
      return;
    }

    const p2 = this.anchorToPoint(item.points[1]);
    if (!p2) return;

    const [spanLeft, spanRight] = this.resolveFibHorizontalSpan(p1.x, p2.x, width);
    const visLeft = Math.max(0, spanLeft);
    const visRight = Math.min(width, spanRight);
    if (visRight <= 0 || visLeft >= width) return;

    const [a1, a2] = item.points;
    const projected: { level: number; price: number; y: number }[] = [];
    for (const level of FIB_LEVELS) {
      const levelPrice = a2.price + (a1.price - a2.price) * level;
      const ly = this.priceToY(levelPrice);
      if (ly !== null) projected.push({ level, price: levelPrice, y: ly });
    }
    if (!projected.length) return;

    const visW = Math.max(1, visRight - visLeft);

    ctx.save();
    ctx.globalAlpha = isDraft ? 0.92 : 1;

    // 1. Subtle translucent fills between adjacent levels
    for (let i = 0; i < projected.length - 1; i++) {
      const topY = Math.min(projected[i].y, projected[i + 1].y);
      const botY = Math.max(projected[i].y, projected[i + 1].y);
      const clampedTop = clamp(topY, -2, height + 2);
      const clampedBot = clamp(botY, -2, height + 2);
      if (clampedBot <= clampedTop) continue;

      ctx.fillStyle = item.color
        ? withAlpha(item.color, i === 3 ? 0.08 : 0.05, FIB_BAND_FILLS[i] ?? "rgba(245, 158, 11, 0.055)")
        : (FIB_BAND_FILLS[i] ?? "rgba(245, 158, 11, 0.055)");
      ctx.fillRect(visLeft, clampedTop, visW, clampedBot - clampedTop);
    }

    // 2. Diagonal anchor guide when selected or drafting
    if (selected || isDraft) {
      const diag = clipSegment(p1.x, p1.y, p2.x, p2.y, -20, -20, width + 20, height + 20);
      if (diag) {
        ctx.beginPath();
        ctx.moveTo(diag[0], diag[1]);
        ctx.lineTo(diag[2], diag[3]);
        ctx.strokeStyle = "rgba(247, 244, 243, 0.32)";
        ctx.lineWidth = 1;
        ctx.setLineDash([3, 3]);
        ctx.stroke();
        ctx.setLineDash([]);
      }
    }

    // 3. Hairline level strokes
    for (const row of projected) {
      if (row.y < -16 || row.y > height + 16) continue;
      const sy = snapHalf(row.y);
      const style = fibStrokeStyle(row.level, selected, item.color);
      ctx.beginPath();
      ctx.moveTo(visLeft, sy);
      ctx.lineTo(visRight, sy);
      ctx.strokeStyle = style.color;
      ctx.lineWidth = style.width;
      ctx.stroke();
    }

    // 4. Crisp left-edge monospace labels with vertical overlap culling
    ctx.font = `600 10px ${mono}`;
    ctx.textAlign = "left";
    ctx.textBaseline = "bottom";

    const priorityOrder = [...projected].sort((u, v) => {
      const rank = (lvl: number) => (lvl === 0 || lvl === 1 ? 0 : lvl === 0.618 ? 1 : lvl === 0.5 ? 2 : 3);
      return rank(u.level) - rank(v.level);
    });
    const drawnLabelYs: number[] = [];
    const labelX = Math.min(visLeft + 6, Math.max(6, width - 90));

    for (const row of priorityOrder) {
      if (row.y < 14 || row.y > height - 4) continue;
      if (drawnLabelYs.some((prevY) => Math.abs(prevY - row.y) < 13)) continue;
      drawnLabelYs.push(row.y);

      const text = `${formatFibRatio(row.level)} (${this.formatPrice(row.price)})`;
      const textW = Math.ceil(ctx.measureText(text).width);
      const textY = row.y - 3;

      // Subtle dark backing scrim keeps monospace figures legible over dense candles
      ctx.fillStyle = "rgba(13, 13, 14, 0.72)";
      ctx.fillRect(labelX - 3, textY - 11, textW + 6, 12);

      ctx.fillStyle = fibLabelColor(row.level, item.color);
      ctx.fillText(text, labelX, textY);
    }

    ctx.restore();

    if (selected || isDraft) {
      const handleColor = selected ? COLORS.bone : (item.color ?? COLORS.amber);
      if (p1.x >= -12 && p1.x <= width + 12 && p1.y >= -12 && p1.y <= height + 12) {
        drawHandle(ctx, p1.x, p1.y, handleColor, selected);
      }
      if (p2.x >= -12 && p2.x <= width + 12 && p2.y >= -12 && p2.y <= height + 12) {
        drawHandle(ctx, p2.x, p2.y, handleColor, selected);
      }
    }
  }

  private drawMeasure(
    ctx: CanvasRenderingContext2D,
    item: DrawingObject,
    selected: boolean,
    isDraft: boolean,
    width: number,
    height: number,
    mono: string,
  ): void {
    const p1 = item.points[0] ? this.anchorToPoint(item.points[0]) : null;
    if (!p1) return;
    if (item.points.length < 2) {
      drawHandle(ctx, p1.x, p1.y, COLORS.emerald, selected);
      return;
    }

    const p2 = this.anchorToPoint(item.points[1]);
    if (!p2) return;

    const [a1, a2] = item.points;
    const isUp = a2.price >= a1.price;
    const fill = isUp ? COLORS.emeraldFill : COLORS.crimsonFill;
    const border = isUp ? COLORS.emerald : COLORS.crimsonDown;
    const calloutBg = isUp ? COLORS.emeraldCalloutBg : COLORS.crimsonCalloutBg;

    const rawLeft = Math.min(p1.x, p2.x);
    const rawRight = Math.max(p1.x, p2.x);
    const rawTop = Math.min(p1.y, p2.y);
    const rawBottom = Math.max(p1.y, p2.y);

    if (rawRight < -40 || rawLeft > width + 40 || rawBottom < -80 || rawTop > height + 80) {
      return;
    }

    const rectW = rawRight - rawLeft;
    const rectH = rawBottom - rawTop;

    // If user just clicked anchor 1 and hasn't dragged yet, draw anchor handle only.
    if (isDraft && rectW < 2 && rectH < 2 && a1.price === a2.price && a1.time === a2.time) {
      drawHandle(ctx, p1.x, p1.y, border, false);
      return;
    }

    const clampedLeft = clamp(rawLeft, -4, width + 4);
    const clampedRight = clamp(rawRight, -4, width + 4);
    const clampedTop = clamp(rawTop, -4, height + 4);
    const clampedBottom = clamp(rawBottom, -4, height + 4);
    const clampedW = Math.max(0, clampedRight - clampedLeft);
    const clampedH = Math.max(0, clampedBottom - clampedTop);

    ctx.save();
    ctx.setLineDash([]);

    // 1. Shaded range rectangle & crisp border
    if (clampedW > 0 && clampedH > 0) {
      ctx.fillStyle = fill;
      ctx.fillRect(clampedLeft, clampedTop, clampedW, clampedH);

      ctx.strokeStyle = selected ? COLORS.bone : border;
      ctx.lineWidth = selected ? 1.75 : 1.25;
      ctx.strokeRect(
        snapHalf(clampedLeft),
        snapHalf(clampedTop),
        Math.max(0, Math.round(clampedW) - 1),
        Math.max(0, Math.round(clampedH) - 1),
      );
    }

    // 2. Centered horizontal & vertical guide arrows inside the selection
    const midX = (rawLeft + rawRight) / 2;
    const midY = (rawTop + rawBottom) / 2;
    const guideStroke = withAlpha(border, 0.88, border);

    if (rectH >= 14 && midX >= -10 && midX <= width + 10) {
      const gx = snapHalf(midX);
      const yFrom = clamp(p1.y, -10, height + 10);
      const yTo = clamp(p2.y, -10, height + 10);
      ctx.beginPath();
      ctx.moveTo(gx, yFrom);
      ctx.lineTo(gx, yTo);
      ctx.strokeStyle = guideStroke;
      ctx.lineWidth = 1.2;
      ctx.stroke();

      if (p2.y >= -6 && p2.y <= height + 6) {
        const angle = p2.y < p1.y ? -Math.PI / 2 : Math.PI / 2;
        drawArrowHead(ctx, gx, p2.y, angle, 5.5, guideStroke);
      }
    }

    if (rectW >= 14 && midY >= -10 && midY <= height + 10) {
      const gy = snapHalf(midY);
      const xFrom = clamp(p1.x, -10, width + 10);
      const xTo = clamp(p2.x, -10, width + 10);
      ctx.beginPath();
      ctx.moveTo(xFrom, gy);
      ctx.lineTo(xTo, gy);
      ctx.strokeStyle = guideStroke;
      ctx.lineWidth = 1.2;
      ctx.stroke();

      if (p2.x >= -6 && p2.x <= width + 6) {
        const angle = p2.x >= p1.x ? 0 : Math.PI;
        drawArrowHead(ctx, p2.x, gy, angle, 5.5, guideStroke);
      }
    }

    // 3. TradingView-grade two-line callout box
    const delta = a2.price - a1.price;
    const pct = a1.price !== 0 ? (delta / Math.abs(a1.price)) * 100 : 0;
    const deltaSign = delta > 0 ? "+" : delta < 0 ? "-" : "";
    const deltaLabel = `${deltaSign}${this.formatPrice(Math.abs(delta))}`;
    const line1 = `${formatSignedPercent(pct)} (${deltaLabel})`;

    const dtSec = Math.abs(a2.time - a1.time);
    const stepSec = this.timeCtx && this.timeCtx.stepSec > 0 ? this.timeCtx.stepSec : 60;
    const bars = Math.round(dtSec / stepSec);
    const line2 = `${bars} ${bars === 1 ? "bar" : "bars"} · ${formatDuration(dtSec)}`;

    const font1 = `700 11.5px ${mono}`;
    const font2 = `500 10px ${mono}`;

    ctx.font = font1;
    const w1 = Math.ceil(ctx.measureText(line1).width);
    ctx.font = font2;
    const w2 = Math.ceil(ctx.measureText(line2).width);

    const padX = 10;
    const padY = 6;
    const boxW = Math.max(w1, w2) + padX * 2;
    const boxH = 38;
    const gap = 8;

    // Keep callout cleanly below the chart legend so it never collides with OHLC / indicator readouts.
    const safeTop = width < 480 ? 54 : 44;
    const anchorCenterX = clamp(midX, 0, width);
    const boxX = Math.round(clamp(anchorCenterX - boxW / 2, 8, Math.max(8, width - boxW - 8)));

    let boxY: number;
    if (isUp) {
      const above = rawTop - boxH - gap;
      const below = rawBottom + gap;
      if (above >= safeTop) {
        boxY = above;
      } else if (below + boxH <= height - 8) {
        boxY = below;
      } else {
        boxY = Math.max(safeTop, rawTop + 8);
      }
    } else {
      const below = rawBottom + gap;
      const above = rawTop - boxH - gap;
      if (below + boxH <= height - 8) {
        boxY = below;
      } else if (above >= safeTop) {
        boxY = above;
      } else {
        boxY = Math.max(safeTop, rawTop + 8);
      }
    }
    boxY = Math.round(clamp(boxY, safeTop, Math.max(safeTop, height - boxH - 8)));

    if (!isDraft) {
      this.calloutRects.set(item.id, { x: boxX, y: boxY, w: boxW, h: boxH });
    }

    // Elevated dark obsidian-tinted callout card
    ctx.save();
    ctx.shadowColor = "rgba(0, 0, 0, 0.5)";
    ctx.shadowBlur = 10;
    ctx.shadowOffsetY = 2;
    roundRectPath(ctx, boxX + 0.5, boxY + 0.5, boxW - 1, boxH - 1, 4);
    ctx.fillStyle = calloutBg;
    ctx.fill();
    ctx.restore();

    roundRectPath(ctx, boxX + 0.5, boxY + 0.5, boxW - 1, boxH - 1, 4);
    ctx.lineWidth = selected ? 1.5 : 1.15;
    ctx.strokeStyle = selected ? COLORS.bone : border;
    ctx.stroke();

    ctx.textAlign = "center";
    ctx.textBaseline = "top";
    const textCenterX = boxX + boxW / 2;

    ctx.font = font1;
    ctx.fillStyle = COLORS.bone;
    ctx.fillText(line1, textCenterX, boxY + padY);

    ctx.font = font2;
    ctx.fillStyle = COLORS.boneMuted;
    ctx.fillText(line2, textCenterX, boxY + padY + 15);

    ctx.restore();

    if (selected || isDraft) {
      const handleColor = selected ? COLORS.bone : border;
      if (p1.x >= -12 && p1.x <= width + 12 && p1.y >= -12 && p1.y <= height + 12) {
        drawHandle(ctx, p1.x, p1.y, handleColor, selected);
      }
      if (p2.x >= -12 && p2.x <= width + 12 && p2.y >= -12 && p2.y <= height + 12) {
        drawHandle(ctx, p2.x, p2.y, handleColor, selected);
      }
    }
  }

  private drawBox(
    ctx: CanvasRenderingContext2D,
    item: DrawingObject,
    selected: boolean,
    isDraft: boolean,
    width: number,
    height: number,
  ): void {
    const p1 = item.points[0] ? this.anchorToPoint(item.points[0]) : null;
    if (!p1) return;
    const baseAccent = item.color ?? COLORS.amber;

    if (item.points.length < 2) {
      drawHandle(ctx, p1.x, p1.y, baseAccent, selected);
      return;
    }

    const p2 = this.anchorToPoint(item.points[1]);
    if (!p2) return;

    const rawLeft = Math.min(p1.x, p2.x);
    const rawRight = Math.max(p1.x, p2.x);
    const rawTop = Math.min(p1.y, p2.y);
    const rawBottom = Math.max(p1.y, p2.y);

    if (rawRight < -20 || rawLeft > width + 20 || rawBottom < -20 || rawTop > height + 20) {
      return;
    }

    const clampedLeft = clamp(rawLeft, -4, width + 4);
    const clampedRight = clamp(rawRight, -4, width + 4);
    const clampedTop = clamp(rawTop, -4, height + 4);
    const clampedBottom = clamp(rawBottom, -4, height + 4);
    const w = Math.max(0, clampedRight - clampedLeft);
    const h = Math.max(0, clampedBottom - clampedTop);

    const fill = item.color ? withAlpha(item.color, 0.11, COLORS.amberFill) : COLORS.amberFill;
    const border = selected
      ? COLORS.bone
      : item.color
        ? withAlpha(item.color, 0.65, COLORS.amberBorder)
        : COLORS.amberBorder;
    const tickColor = selected
      ? COLORS.bone
      : item.color
        ? withAlpha(item.color, 0.9, COLORS.amber)
        : COLORS.amber;

    ctx.save();
    ctx.setLineDash([]);
    ctx.globalAlpha = isDraft ? 0.92 : 1;

    if (w > 0 && h > 0) {
      ctx.fillStyle = fill;
      ctx.fillRect(clampedLeft, clampedTop, w, h);

      ctx.strokeStyle = border;
      ctx.lineWidth = selected ? 1.6 : 1.25;
      ctx.strokeRect(
        snapHalf(clampedLeft),
        snapHalf(clampedTop),
        Math.max(0, Math.round(w) - 1),
        Math.max(0, Math.round(h) - 1),
      );

      // Subtle top and bottom edge anchor ticks
      if (rawRight - rawLeft >= 24) {
        const centerX = (rawLeft + rawRight) / 2;
        if (centerX >= 8 && centerX <= width - 8) {
          const halfTick = Math.min(10, (rawRight - rawLeft) * 0.16);
          ctx.strokeStyle = tickColor;
          ctx.lineWidth = 2;
          ctx.lineCap = "round";

          if (rawTop >= -4 && rawTop <= height + 4) {
            const ty = snapHalf(rawTop);
            ctx.beginPath();
            ctx.moveTo(centerX - halfTick, ty);
            ctx.lineTo(centerX + halfTick, ty);
            ctx.stroke();
          }
          if (rawBottom >= -4 && rawBottom <= height + 4) {
            const by = snapHalf(rawBottom);
            ctx.beginPath();
            ctx.moveTo(centerX - halfTick, by);
            ctx.lineTo(centerX + halfTick, by);
            ctx.stroke();
          }
        }
      }
    }

    ctx.restore();

    if (selected || isDraft) {
      const handleColor = selected ? COLORS.bone : baseAccent;
      const corners: ScreenPoint[] = selected
        ? [
            { x: rawLeft, y: rawTop },
            { x: rawRight, y: rawTop },
            { x: rawRight, y: rawBottom },
            { x: rawLeft, y: rawBottom },
          ]
        : [p1, p2];
      for (const corner of corners) {
        if (corner.x >= -12 && corner.x <= width + 12 && corner.y >= -12 && corner.y <= height + 12) {
          drawHandle(ctx, corner.x, corner.y, handleColor, selected);
        }
      }
    }
  }

  private drawAlert(
    ctx: CanvasRenderingContext2D,
    item: DrawingObject,
    selected: boolean,
    isDraft: boolean,
    width: number,
    height: number,
    mono: string,
  ): void {
    const p1 = item.points[0];
    if (!p1) return;
    const rawY = this.priceToY(p1.price);
    if (rawY === null || rawY < -28 || rawY > height + 28) return;

    const sy = snapHalf(rawY);
    const triggered = item.triggered === true;
    const accent = triggered ? COLORS.emerald : (item.color ?? COLORS.amber);
    const badgeBg = triggered ? COLORS.hitBadgeBg : COLORS.amberBadgeBg;

    ctx.save();
    ctx.globalAlpha = isDraft ? 0.9 : 1;

    // Full-width crisp dashed alert line
    ctx.beginPath();
    ctx.moveTo(0, sy);
    ctx.lineTo(width, sy);
    ctx.strokeStyle = accent;
    ctx.lineWidth = selected ? 1.8 : 1.4;
    ctx.setLineDash([4, 3]);
    ctx.stroke();
    ctx.setLineDash([]);

    // Left-inside badge (`ALERT · $45.0K` or `HIT · $45.0K`) with drawn bell glyph
    const prefix = triggered ? "HIT · " : "ALERT · ";
    const priceText = this.formatPrice(p1.price);
    const font = `700 10.5px ${mono}`;
    ctx.font = font;

    const prefixW = ctx.measureText(prefix).width;
    const priceW = ctx.measureText(priceText).width;
    const iconArea = 14;
    const padLeft = 6;
    const padRight = 7;
    const badgeW = Math.ceil(padLeft + iconArea + prefixW + priceW + padRight);
    const badgeH = 19;
    const badgeX = 10;
    const badgeY = Math.round(clamp(rawY - badgeH / 2, 3, Math.max(3, height - badgeH - 3)));

    if (!isDraft) {
      this.alertBadgeRects.set(item.id, { x: badgeX, y: badgeY, w: badgeW, h: badgeH });
    }

    roundRectPath(ctx, badgeX + 0.5, badgeY + 0.5, badgeW - 1, badgeH - 1, 3);
    ctx.fillStyle = badgeBg;
    ctx.fill();
    ctx.lineWidth = selected ? 1.4 : 1;
    ctx.strokeStyle = selected ? COLORS.bone : accent;
    ctx.stroke();

    const centerY = badgeY + badgeH / 2;
    drawBellGlyph(ctx, badgeX + padLeft + 4.5, centerY, accent, triggered);

    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    const textX = badgeX + padLeft + iconArea;

    ctx.fillStyle = accent;
    ctx.fillText(prefix, textX, centerY + 0.5);

    ctx.fillStyle = COLORS.bone;
    ctx.fillText(priceText, textX + prefixW, centerY + 0.5);

    ctx.restore();
  }
}
