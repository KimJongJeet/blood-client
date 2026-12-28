import type {
  IPrimitivePaneRenderer,
  IPrimitivePaneView,
  ISeriesPrimitive,
  PrimitiveHoveredItem,
  PrimitivePaneViewZOrder,
  SeriesAttachedParameter,
  Time,
  UTCTimestamp,
} from "lightweight-charts";

export type BubbleMarkRole = "dev" | "mine" | "sniper" | "bundler" | "whale";

export type BubbleMark = {
  /** Candle timestamp in unix seconds (unshifted). */
  time: number;
  /** Exact candle low/high/close so bubbles anchor cleanly above/below wicks. */
  low: number;
  high: number;
  close: number;
  buy: boolean;
  role: BubbleMarkRole;
  usd: number;
  /** Number of aggregated trades on this candle+role+side. */
  count: number;
  /** Short crisp badge text: DB, DS, B, S, SB, SS, BND, W */
  label: string;
  /** Timestamp of latest trade in this bucket (ms). */
  at: number;
};

export type HoveredBubbleMark = {
  mark: BubbleMark;
  /** Screen pixel coordinates inside the chart container (CSS px). */
  x: number;
  y: number;
  /** Extra hidden marks stacked in this candle-side if overflowed. */
  extraCount: number;
};

type BubbleVisualStyle = {
  fill: string;
  hoverFill: string;
  ring: string;
  hoverRing: string;
  ringWidth: number;
  text: string;
  fallbackLabel: string;
};

type CandleSideGroup = {
  time: number;
  shiftedTime: UTCTimestamp;
  buy: boolean;
  anchorPrice: number;
  visible: BubbleMark[];
  extraCount: number;
};

type RenderedBubble = {
  mark: BubbleMark;
  cx: number;
  cy: number;
  r: number;
  extraCount: number;
};

type RenderedChip = {
  mark: BubbleMark;
  cx: number;
  cy: number;
  halfW: number;
  halfH: number;
  extraCount: number;
};

type DeferredHover = {
  mark: BubbleMark;
  cx: number;
  cy: number;
  r: number;
  extraCount: number;
};

const TWO_PI = Math.PI * 2;
/** Maximum visible circular badges stacked per candle-side before showing a +N chip. */
const MAX_STACK_PER_SIDE = 3;
/** Adaptive bubble radius bounds in CSS pixels. */
const RADIUS_ROOMY = 8.5;
const RADIUS_TIGHT = 6.8;
const BAR_SPACING_ROOMY = 8;
const BAR_SPACING_TIGHT = 2.5;
/** Vertical viewport clamp bounds so badges never clip at the pane edges. */
const EDGE_TOP_MARGIN = 16;
const EDGE_BOTTOM_MARGIN = 18;
/** Skip bubbles for candles panned far outside the vertical viewport. */
const VERTICAL_CULL_PAD = 44;
/** Extra hit-test radius around each rendered bubble in CSS pixels. */
const HIT_PADDING = 4;
/** Overflow micro-chip dimensions in CSS pixels. */
const CHIP_HEIGHT = 12;
const CHIP_FONT_SIZE = 8;

/** Outer obsidian separation ring and wick-to-bubble hairline stem colors. */
const HALO_COLOR = "rgba(13, 13, 14, 0.94)";
const HALO_WIDTH = 2.4;
const STEM_COLOR = "rgba(255, 255, 255, 0.22)";
const STEM_HOVER_COLOR = "rgba(255, 255, 255, 0.44)";
const CHIP_BG = "#18181b";
const CHIP_BORDER = "rgba(247, 244, 243, 0.28)";
const CHIP_TEXT = "#f7f4f3";
const DEFAULT_FONT_FAMILY = "Inter, ui-sans-serif, system-ui, -apple-system, sans-serif";

/** Stack priority per candle-side: mine > dev > sniper > bundler > whale. */
const ROLE_PRIORITY: Record<BubbleMarkRole, number> = {
  mine: 0,
  dev: 1,
  sniper: 2,
  bundler: 3,
  whale: 4,
};

/** Blood obsidian-tuned high-contrast badge palette (restrained tinted rims + dark obsidian cutout halo). */
const ROLE_STYLE: Record<BubbleMarkRole, { buy: BubbleVisualStyle; sell: BubbleVisualStyle }> = {
  dev: {
    buy: {
      fill: "#15803d",
      hoverFill: "#16a34a",
      ring: "rgba(187, 247, 208, 0.48)",
      hoverRing: "#bbf7d0",
      ringWidth: 1,
      text: "#ffffff",
      fallbackLabel: "DB",
    },
    sell: {
      fill: "#b91c1c",
      hoverFill: "#dc2626",
      ring: "rgba(254, 202, 202, 0.48)",
      hoverRing: "#fecaca",
      ringWidth: 1,
      text: "#ffffff",
      fallbackLabel: "DS",
    },
  },
  mine: {
    buy: {
      fill: "#f7f4f3",
      hoverFill: "#ffffff",
      ring: "#22c55e",
      hoverRing: "#4ade80",
      ringWidth: 1.5,
      text: "#09090b",
      fallbackLabel: "B",
    },
    sell: {
      fill: "#2a080c",
      hoverFill: "#3d0c12",
      ring: "#ef4444",
      hoverRing: "#f87171",
      ringWidth: 1.5,
      text: "#ff6f68",
      fallbackLabel: "S",
    },
  },
  sniper: {
    buy: {
      fill: "#b45309",
      hoverFill: "#d97706",
      ring: "rgba(253, 230, 138, 0.48)",
      hoverRing: "#fde68a",
      ringWidth: 1,
      text: "#ffffff",
      fallbackLabel: "SB",
    },
    sell: {
      fill: "#92400e",
      hoverFill: "#b45309",
      ring: "rgba(253, 230, 138, 0.48)",
      hoverRing: "#fde68a",
      ringWidth: 1,
      text: "#ffffff",
      fallbackLabel: "SS",
    },
  },
  bundler: {
    buy: {
      fill: "#9a3412",
      hoverFill: "#c2410c",
      ring: "rgba(251, 146, 60, 0.52)",
      hoverRing: "#fdba74",
      ringWidth: 1,
      text: "#ffffff",
      fallbackLabel: "BND",
    },
    sell: {
      fill: "#991b1b",
      hoverFill: "#b91c1c",
      ring: "rgba(248, 113, 113, 0.52)",
      hoverRing: "#fca5a5",
      ringWidth: 1,
      text: "#ffffff",
      fallbackLabel: "BND",
    },
  },
  whale: {
    buy: {
      fill: "#0f766e",
      hoverFill: "#0d9488",
      ring: "rgba(153, 246, 228, 0.48)",
      hoverRing: "#99f6e4",
      ringWidth: 1,
      text: "#ffffff",
      fallbackLabel: "W",
    },
    sell: {
      fill: "#9f1239",
      hoverFill: "#be123c",
      ring: "rgba(253, 164, 175, 0.48)",
      hoverRing: "#fda4af",
      ringWidth: 1,
      text: "#ffffff",
      fallbackLabel: "W",
    },
  },
};

function clamp(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value;
}

function bubbleKey(mark: BubbleMark): string {
  return `${mark.time}:${mark.buy ? "b" : "s"}:${mark.role}:${mark.at}`;
}

function sameMark(a: BubbleMark | null, b: BubbleMark | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.time === b.time && a.buy === b.buy && a.role === b.role && a.at === b.at;
}

function adaptiveRadius(barSpacing: number): number {
  if (!Number.isFinite(barSpacing) || barSpacing >= BAR_SPACING_ROOMY) return RADIUS_ROOMY;
  if (barSpacing <= BAR_SPACING_TIGHT) return RADIUS_TIGHT;
  const t = (barSpacing - BAR_SPACING_TIGHT) / (BAR_SPACING_ROOMY - BAR_SPACING_TIGHT);
  return RADIUS_TIGHT + t * (RADIUS_ROOMY - RADIUS_TIGHT);
}

function resolveAnchorPrice(mark: BubbleMark): number {
  const target = mark.buy ? mark.low : mark.high;
  if (Number.isFinite(target) && target > 0) return target;
  return Number.isFinite(mark.close) && mark.close > 0 ? mark.close : 0;
}

function groupMarks(marks: BubbleMark[], shiftSec: number): CandleSideGroup[] {
  if (!marks.length) return [];

  const byKey = new Map<string, BubbleMark[]>();
  for (const mark of marks) {
    if (!Number.isFinite(mark.time)) continue;
    const key = `${mark.time}:${mark.buy ? "b" : "s"}`;
    const list = byKey.get(key);
    if (list) list.push(mark);
    else byKey.set(key, [mark]);
  }

  const groups: CandleSideGroup[] = [];
  for (const list of byKey.values()) {
    list.sort(
      (a, b) =>
        ROLE_PRIORITY[a.role] - ROLE_PRIORITY[b.role] ||
        b.usd - a.usd ||
        b.at - a.at,
    );

    const first = list[0];
    let anchorPrice = resolveAnchorPrice(first);
    for (let i = 1; i < list.length; i++) {
      const candidate = resolveAnchorPrice(list[i]);
      if (candidate <= 0) continue;
      if (anchorPrice <= 0) {
        anchorPrice = candidate;
      } else if (first.buy) {
        if (candidate < anchorPrice) anchorPrice = candidate;
      } else if (candidate > anchorPrice) {
        anchorPrice = candidate;
      }
    }

    if (anchorPrice <= 0) continue;

    groups.push({
      time: first.time,
      shiftedTime: (first.time + shiftSec) as UTCTimestamp,
      buy: first.buy,
      anchorPrice,
      visible: list.slice(0, MAX_STACK_PER_SIDE),
      extraCount: Math.max(0, list.length - MAX_STACK_PER_SIDE),
    });
  }

  // Chronological order so newer candles layer naturally over older ones when densely zoomed out.
  groups.sort((a, b) => a.time - b.time || (a.buy === b.buy ? 0 : a.buy ? -1 : 1));
  return groups;
}

/** Binary search first index where group.shiftedTime >= targetTime. */
function lowerBoundTime(groups: CandleSideGroup[], targetTime: number): number {
  let low = 0;
  let high = groups.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if ((groups[mid].shiftedTime as number) < targetTime) low = mid + 1;
    else high = mid;
  }
  return low;
}

function roundedRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number,
): void {
  const r = Math.min(radius, width * 0.5, height * 0.5);
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + width - r, y);
  ctx.arcTo(x + width, y, x + width, y + r, r);
  ctx.lineTo(x + width, y + height - r);
  ctx.arcTo(x + width, y + height, x + width - r, y + height, r);
  ctx.lineTo(x + r, y + height);
  ctx.arcTo(x, y + height, x, y + height - r, r);
  ctx.lineTo(x, y + r);
  ctx.arcTo(x, y, x + r, y, r);
  ctx.closePath();
}

/** Computes crisp, non-collapsing Y coordinates for a candle-side stack clamped gently inside [minY, maxY]. */
function layoutStackY(
  wickY: number,
  buy: boolean,
  count: number,
  extraCount: number,
  radius: number,
  minY: number,
  maxY: number,
): { centers: number[]; chipY: number | null } {
  const dir = buy ? 1 : -1;
  const wickGap = Math.max(7, Math.round(radius * 0.95));
  const idealStep = radius * 2 + 4.5;
  const minStep = radius * 1.42;
  const chipOffset = extraCount > 0 ? radius + 2.5 + CHIP_HEIGHT * 0.5 : 0;

  const idealY0 = wickY + dir * (wickGap + radius);
  const clampedY0 = clamp(idealY0, minY, maxY);
  const availToEdge = dir > 0 ? maxY - clampedY0 : clampedY0 - minY;
  const fullSpan = (count - 1) * idealStep + chipOffset;
  const compactSpan = (count - 1) * minStep + chipOffset;

  let startY = clampedY0;
  let step = idealStep;

  if (fullSpan > availToEdge) {
    if (availToEdge >= compactSpan) {
      step = count > 1 ? Math.max(minStep, (availToEdge - chipOffset) / (count - 1)) : idealStep;
    } else {
      const totalRoom = Math.max(0, maxY - minY);
      if (totalRoom >= compactSpan) {
        step = minStep;
        startY = dir > 0 ? maxY - compactSpan : minY + compactSpan;
      } else {
        const usable = Math.max(0, totalRoom - chipOffset);
        step = count > 1 ? usable / (count - 1) : 0;
        startY = dir > 0 ? minY : maxY;
      }
    }
  }

  const centers: number[] = new Array(count);
  for (let i = 0; i < count; i++) {
    centers[i] = clamp(startY + dir * (i * step), minY, maxY);
  }

  const chipY =
    extraCount > 0
      ? clamp(centers[count - 1] + dir * chipOffset, minY, maxY)
      : null;

  return { centers, chipY };
}

function badgeFontSize(labelLength: number, radius: number): number {
  const scale = labelLength <= 1 ? 1.12 : labelLength === 2 ? 0.88 : 0.68;
  return Math.max(5.5, Math.round(radius * scale * 2) / 2);
}

function opticalVerticalOffset(ctx: CanvasRenderingContext2D, text: string): number {
  const metrics = ctx.measureText(text);
  if (
    typeof metrics.actualBoundingBoxAscent === "number" &&
    typeof metrics.actualBoundingBoxDescent === "number"
  ) {
    return clamp((metrics.actualBoundingBoxAscent - metrics.actualBoundingBoxDescent) * 0.5, -1.5, 1.5);
  }
  return 0.4;
}

function drawBubble(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  radius: number,
  mark: BubbleMark,
  fontFamily: string,
  hovered: boolean,
): void {
  const palette = mark.buy ? ROLE_STYLE[mark.role].buy : ROLE_STYLE[mark.role].sell;
  const label = (mark.label.trim() || palette.fallbackLabel).toUpperCase();
  const drawR = hovered ? radius + 1.5 : radius;
  const ringWidth = hovered ? palette.ringWidth + 0.4 : palette.ringWidth;

  // 1. Subtle focused rim when hovered (clean, restrained, zero blurry neon shadow).
  if (hovered) {
    ctx.beginPath();
    ctx.arc(cx, cy, drawR + HALO_WIDTH + 1.25, 0, TWO_PI);
    ctx.save();
    ctx.globalAlpha = 0.28;
    ctx.fillStyle = palette.hoverRing;
    ctx.fill();
    ctx.restore();
  }

  // 2. Crisp obsidian outer halo so overlapping bubbles cleanly separate from each other and candles.
  ctx.beginPath();
  ctx.arc(cx, cy, drawR + HALO_WIDTH, 0, TWO_PI);
  ctx.fillStyle = HALO_COLOR;
  ctx.fill();

  // 3. Solid high-contrast badge fill.
  ctx.beginPath();
  ctx.arc(cx, cy, drawR, 0, TWO_PI);
  ctx.fillStyle = hovered ? palette.hoverFill : palette.fill;
  ctx.fill();

  // 4. Razor-sharp inset ring.
  ctx.beginPath();
  ctx.arc(cx, cy, Math.max(1, drawR - ringWidth * 0.5), 0, TWO_PI);
  ctx.lineWidth = ringWidth;
  ctx.strokeStyle = hovered ? palette.hoverRing : palette.ring;
  ctx.stroke();

  // 5. Crisp optically centered bold label.
  const fontSize = badgeFontSize(label.length, drawR);
  ctx.font = `800 ${fontSize}px ${fontFamily}`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillStyle = palette.text;
  const maxTextWidth = Math.max(6, (drawR - ringWidth - 0.8) * 1.92);
  const yOffset = opticalVerticalOffset(ctx, label);
  ctx.fillText(label, cx, cy + yOffset, maxTextWidth);
}

function drawOverflowChip(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  extraCount: number,
  fontFamily: string,
): { halfW: number; halfH: number } {
  const text = `+${extraCount}`;
  ctx.font = `700 ${CHIP_FONT_SIZE}px ${fontFamily}`;
  const measured = ctx.measureText(text).width;
  const width = Math.max(17, Math.ceil(measured + 7));
  const height = CHIP_HEIGHT;
  const halfW = width * 0.5;
  const halfH = height * 0.5;
  const x = cx - halfW;
  const y = cy - halfH;

  // Dark separation halo behind micro-chip.
  roundedRectPath(ctx, x - 1.5, y - 1.5, width + 3, height + 3, (height + 3) * 0.5);
  ctx.fillStyle = HALO_COLOR;
  ctx.fill();

  // Sleek obsidian pill chip.
  roundedRectPath(ctx, x, y, width, height, halfH);
  ctx.fillStyle = CHIP_BG;
  ctx.fill();
  ctx.lineWidth = 1;
  ctx.strokeStyle = CHIP_BORDER;
  ctx.stroke();

  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillStyle = CHIP_TEXT;
  const yOffset = opticalVerticalOffset(ctx, text);
  ctx.fillText(text, cx, cy + yOffset);

  return { halfW, halfH };
}

/**
 * Axiom / TradingView-grade circular trade badge bubble canvas primitive for lightweight-charts 5.4+.
 * Renders role-coded circular badges with obsidian separation halos, hairline wick stems,
 * non-chaotic stacking capped at 3 per candle-side (+N overflow chip), and instant hit-testing.
 */
export class MarkersPrimitive implements ISeriesPrimitive<Time> {
  private attachedParam: SeriesAttachedParameter<Time> | null = null;
  private requestUpdate: () => void = () => {};
  private fontFamily: string;
  private readonly explicitFont: boolean;

  private groups: CandleSideGroup[] = [];
  private visible = true;
  private hovered: BubbleMark | null = null;

  private rendered: RenderedBubble[] = [];
  private renderedChips: RenderedChip[] = [];

  private readonly views: readonly IPrimitivePaneView[];
  private readonly renderer: IPrimitivePaneRenderer;

  constructor(fontFamily?: string) {
    this.explicitFont = Boolean(fontFamily && fontFamily.trim());
    this.fontFamily = this.explicitFont ? fontFamily!.trim() : DEFAULT_FONT_FAMILY;

    this.renderer = {
      draw: (target) => {
        target.useMediaCoordinateSpace(({ context, mediaSize }) => {
          this.draw(context, mediaSize.width, mediaSize.height);
        });
      },
    };

    const zOrder: PrimitivePaneViewZOrder = "top";
    this.views = [
      {
        zOrder: () => zOrder,
        renderer: () => (this.visible && this.groups.length > 0 ? this.renderer : null),
      },
    ];
  }

  attached(param: SeriesAttachedParameter<Time>): void {
    this.attachedParam = param;
    this.requestUpdate = param.requestUpdate;
    if (!this.explicitFont) {
      const chartFont = param.chart.options().layout.fontFamily;
      if (chartFont && chartFont.trim()) {
        this.fontFamily = chartFont;
      }
    }
    this.requestUpdate();
  }

  detached(): void {
    this.attachedParam = null;
    this.requestUpdate = () => {};
    this.rendered = [];
    this.renderedChips = [];
  }

  paneViews(): readonly IPrimitivePaneView[] {
    return this.views;
  }

  setMarks(marks: BubbleMark[], shiftSec: number): void {
    this.groups = groupMarks(marks, shiftSec);
    if (!this.groups.length) {
      this.rendered = [];
      this.renderedChips = [];
    }
    this.requestUpdate();
  }

  setVisible(visible: boolean): void {
    if (this.visible === visible) return;
    this.visible = visible;
    if (!visible) {
      this.rendered = [];
      this.renderedChips = [];
    }
    this.requestUpdate();
  }

  setHovered(mark: BubbleMark | null): void {
    if (sameMark(this.hovered, mark)) return;
    this.hovered = mark;
    this.requestUpdate();
  }

  /**
   * Hit-tests rendered trade badge bubbles top-most first within (radius + 4px).
   * Returns a HoveredBubbleMark enriched with lightweight-charts PrimitiveHoveredItem fields
   * so both Chart.tsx tooltips and native chart pointer hover work seamlessly.
   */
  hitTest(x: number, y: number): (HoveredBubbleMark & PrimitiveHoveredItem) | null {
    if (!this.visible || !Number.isFinite(x) || !Number.isFinite(y)) return null;

    let bestPaddingHit: RenderedBubble | null = null;
    let bestPaddingDistSq = Infinity;

    // Check top-most rendered bubbles first.
    for (let i = this.rendered.length - 1; i >= 0; i--) {
      const item = this.rendered[i];
      const dx = x - item.cx;
      const dy = y - item.cy;
      const distSq = dx * dx + dy * dy;

      // Direct hit inside the bubble circle wins immediately because it visually occludes anything beneath it.
      if (distSq <= item.r * item.r) {
        return {
          mark: item.mark,
          x: item.cx,
          y: item.cy,
          extraCount: item.extraCount,
          externalId: bubbleKey(item.mark),
          zOrder: "top",
          cursorStyle: "pointer",
          distance: Math.sqrt(distSq),
          hitTestPriority: 2,
          itemType: "marker",
        };
      }

      const outerR = item.r + HIT_PADDING;
      if (distSq <= outerR * outerR && distSq < bestPaddingDistSq) {
        bestPaddingHit = item;
        bestPaddingDistSq = distSq;
      }
    }

    if (bestPaddingHit) {
      return {
        mark: bestPaddingHit.mark,
        x: bestPaddingHit.cx,
        y: bestPaddingHit.cy,
        extraCount: bestPaddingHit.extraCount,
        externalId: bubbleKey(bestPaddingHit.mark),
        zOrder: "top",
        cursorStyle: "pointer",
        distance: Math.sqrt(bestPaddingDistSq),
        hitTestPriority: 2,
        itemType: "marker",
      };
    }

    // Check overflow +N micro-chips top-most first so hovering them also reveals the stack tooltip.
    for (let i = this.renderedChips.length - 1; i >= 0; i--) {
      const chip = this.renderedChips[i];
      const dx = Math.abs(x - chip.cx);
      const dy = Math.abs(y - chip.cy);
      if (dx <= chip.halfW + 3 && dy <= chip.halfH + 3) {
        return {
          mark: chip.mark,
          x: chip.cx,
          y: chip.cy,
          extraCount: chip.extraCount,
          externalId: `${bubbleKey(chip.mark)}:overflow`,
          zOrder: "top",
          cursorStyle: "pointer",
          distance: Math.hypot(dx, dy),
          hitTestPriority: 2,
          itemType: "marker",
        };
      }
    }

    return null;
  }

  private draw(ctx: CanvasRenderingContext2D, width: number, height: number): void {
    this.rendered = [];
    this.renderedChips = [];

    if (!this.visible || !this.attachedParam || this.groups.length === 0 || width <= 0 || height <= 0) {
      return;
    }

    const { chart, series } = this.attachedParam;
    const timeScale = chart.timeScale();
    const barSpacing = timeScale.options().barSpacing;
    const radius = width < 460 ? Math.min(adaptiveRadius(barSpacing), 7.4) : adaptiveRadius(barSpacing);
    const minY = width < 460 ? 52 : EDGE_TOP_MARGIN;
    const maxY = Math.max(minY, height - EDGE_BOTTOM_MARGIN);
    const horizontalPad = radius + 14;
    const minSep = radius * 2.15;
    const placedBuy: { x: number; y: number }[] = [];
    const placedSell: { x: number; y: number }[] = [];

    // Narrow scan window to the visible time range when numeric timestamps are available.
    let startIdx = 0;
    let endIdx = this.groups.length;
    const visibleRange = timeScale.getVisibleRange();
    if (visibleRange && typeof visibleRange.from === "number" && typeof visibleRange.to === "number") {
      startIdx = Math.max(0, lowerBoundTime(this.groups, visibleRange.from) - 4);
      endIdx = Math.min(this.groups.length, lowerBoundTime(this.groups, visibleRange.to) + 4);
    }

    let deferredHover: DeferredHover | null = null;

    ctx.save();
    ctx.lineCap = "round";
    ctx.lineJoin = "round";

    for (let g = startIdx; g < endIdx; g++) {
      const group = this.groups[g];
      const xCoord = timeScale.timeToCoordinate(group.shiftedTime);
      if (xCoord === null || !Number.isFinite(xCoord)) continue;
      if (xCoord < -horizontalPad || xCoord > width + horizontalPad) continue;

      const wickCoord = series.priceToCoordinate(group.anchorPrice);
      if (wickCoord === null || !Number.isFinite(wickCoord)) continue;
      if (wickCoord < -VERTICAL_CULL_PAD || wickCoord > height + VERTICAL_CULL_PAD) continue;

      const { centers, chipY } = layoutStackY(
        wickCoord,
        group.buy,
        group.visible.length,
        group.extraCount,
        radius,
        minY,
        maxY,
      );

      // Avoid horizontal pileups across adjacent candles by staggering colliding bubbles cleanly.
      const occupied = group.buy ? placedBuy : placedSell;
      const stepDir = group.buy ? 1 : -1;
      for (let i = 0; i < centers.length; i++) {
        let cy = centers[i];
        for (let pass = 0; pass < 4; pass++) {
          let collided = false;
          for (let j = occupied.length - 1; j >= 0 && j >= occupied.length - 12; j--) {
            const prev = occupied[j];
            if (Math.abs(xCoord - prev.x) < minSep && Math.abs(cy - prev.y) < minSep) {
              cy = clamp(cy + stepDir * minSep, minY, maxY);
              collided = true;
              break;
            }
          }
          if (!collided) break;
        }
        centers[i] = cy;
        occupied.push({ x: xCoord, y: cy });
      }

      let groupHovered = false;
      if (this.hovered) {
        for (let i = 0; i < group.visible.length; i++) {
          if (sameMark(this.hovered, group.visible[i])) {
            groupHovered = true;
            break;
          }
        }
      }

      // Draw crisp 1px connecting hairline stem from candle wick toward the stack.
      const firstCy = centers[0];
      const outerCy = chipY ?? centers[centers.length - 1];
      const stemX = Math.round(xCoord) + 0.5;
      if (group.buy) {
        const stemStart = clamp(wickCoord + 2, 0, height);
        if (firstCy - radius > stemStart + 1) {
          ctx.beginPath();
          ctx.moveTo(stemX, stemStart);
          ctx.lineTo(stemX, outerCy);
          ctx.lineWidth = 1;
          ctx.strokeStyle = groupHovered ? STEM_HOVER_COLOR : STEM_COLOR;
          ctx.stroke();
        }
      } else {
        const stemStart = clamp(wickCoord - 2, 0, height);
        if (firstCy + radius < stemStart - 1) {
          ctx.beginPath();
          ctx.moveTo(stemX, stemStart);
          ctx.lineTo(stemX, outerCy);
          ctx.lineWidth = 1;
          ctx.strokeStyle = groupHovered ? STEM_HOVER_COLOR : STEM_COLOR;
          ctx.stroke();
        }
      }

      // Draw overflow +N micro-chip at the outer tip before bubbles so bubbles remain cleanly layered.
      if (group.extraCount > 0 && chipY !== null) {
        const { halfW, halfH } = drawOverflowChip(ctx, xCoord, chipY, group.extraCount, this.fontFamily);
        this.renderedChips.push({
          mark: group.visible[group.visible.length - 1],
          cx: xCoord,
          cy: chipY,
          halfW,
          halfH,
          extraCount: group.extraCount,
        });
      }

      // Paint outermost to innermost so higher-priority roles (mine > dev > sniper > bundler > whale) stay on top.
      for (let i = group.visible.length - 1; i >= 0; i--) {
        const mark = group.visible[i];
        const cy = centers[i];
        if (sameMark(this.hovered, mark)) {
          deferredHover = {
            mark,
            cx: xCoord,
            cy,
            r: radius,
            extraCount: group.extraCount,
          };
          continue;
        }
        drawBubble(ctx, xCoord, cy, radius, mark, this.fontFamily, false);
        this.rendered.push({
          mark,
          cx: xCoord,
          cy,
          r: radius,
          extraCount: group.extraCount,
        });
      }
    }

    // Paint the hovered bubble last so its enlarged ring & halo sit above all adjacent candles.
    if (deferredHover) {
      drawBubble(
        ctx,
        deferredHover.cx,
        deferredHover.cy,
        deferredHover.r,
        deferredHover.mark,
        this.fontFamily,
        true,
      );
      this.rendered.push({
        mark: deferredHover.mark,
        cx: deferredHover.cx,
        cy: deferredHover.cy,
        r: deferredHover.r + 1.5,
        extraCount: deferredHover.extraCount,
      });
    }

    ctx.restore();
  }
}
