import type {
  AreaData,
  AutoscaleInfo,
  CandlestickData,
  HistogramData,
  IChartApi,
  IPriceLine,
  ISeriesApi,
  LineData,
  LineStyle,
  PriceFormatCustom,
  UTCTimestamp,
} from "lightweight-charts";
import { bounds, type Candle, type Cut, indexAt, lasts, type Own } from "@/lib/candles";
import { amount, dollars, price } from "@/lib/money";
import { createStore } from "@/lib/store";
import {
  type AnchorPoint,
  type DrawingObject,
  DrawingsPrimitive,
  type DrawTool,
  loadDrawings,
  saveDrawings,
} from "./drawings-primitive";
import {
  type ChartStyle,
  computeBollinger,
  computeEma,
  computeIndicatorSnapshot,
  computeVwap,
  DEFAULT_INDICATORS,
  INDICATOR_META,
  type IndicatorPoint,
  type IndicatorPrefs,
  type IndicatorValues,
  toHeikinAshi,
} from "./indicators";
import { type BubbleMark, type HoveredBubbleMark, MarkersPrimitive } from "./markers-primitive";
import { Ticker } from "./ticker";

type Library = typeof import("lightweight-charts");

/** All that is known of a cut so far. `whole` means that there are no older candles, `asked` is when it was last brought up to
 *  date, `ours` that it comes from our Blood node, and `spare` that it comes from the secondary feed. */
export type Track = { cut: Cut; candles: Candle[]; whole: boolean; asked: number; spare: boolean; ours?: boolean };

export type MarkRole = "dev" | "mine" | "sniper" | "bundler" | "whale";

export type ChartMarkEvent = {
  id: string;
  at: number; // ms
  buy: boolean;
  usd: number;
  role: MarkRole;
};

export type ChartLine = {
  id: string;
  price: number;
  title: string;
  color: string;
  style?: "dashed" | "dotted" | "solid";
};

export type RoleFlow = { bought: number; sold: number };
export type CandleFlow = Record<MarkRole, RoleFlow>;

/** The candle under the pointer, or the last one, and aggregated trader flow inside it, in dollars. */
export type Look = { cut: Cut; candle: Candle; bought: number; sold: number; flow: CandleFlow };

export type TriggeredAlert = {
  id: string;
  price: number;
  priceLabel: string;
  direction: "above" | "below";
};

export type ChartView = {
  look: Look | null;
  away: boolean;
  maxHigh: number | null;
  cut: Cut | null;
  tool: DrawTool;
  magnet: boolean;
  drawingsHidden: boolean;
  drawingCount: number;
  alertCount: number;
  selectedDrawingId: string | null;
  canUndo: boolean;
  canRedo: boolean;
  hoveredMark: HoveredBubbleMark | null;
  autoScale: boolean;
  countdown: string | null;
  indicators: IndicatorValues;
  triggeredAlert: TriggeredAlert | null;
};

type IndicatorSeriesKey = "ema9" | "ema20" | "ema50" | "vwap" | "bbUpper" | "bbMid" | "bbLower";

const [UP, DOWN] = ["#26c982", "#e32433"];
const [UP_FAINT, DOWN_FAINT] = ["rgba(38, 201, 130, 0.34)", "rgba(227, 36, 51, 0.44)"];
const GRID_COLOR = "rgba(255, 255, 255, 0.055)";
const TRANSPARENT = "rgba(0, 0, 0, 0)";
/** Candles of empty room between the last one and the right edge for established charts. */
const AHEAD = 10;
/** With fewer candles than this to the left of the view, older ones are asked for. */
const NEAR = 80;
/** Cap whale markers to the top N largest whale candle-sides so candles stay legible. */
const MAX_WHALE_MARKERS = 25;
/** Maximum undo/redo drawing history snapshots kept in memory. */
const MAX_HISTORY = 50;

/** Matches `ROLE_PRIORITY` in `markers-primitive.ts` so candle-side stacking is deterministic. */
const ROLE_ORDER: Record<MarkRole, number> = {
  mine: 0,
  dev: 1,
  sniper: 2,
  bundler: 3,
  whale: 4,
};

function clamp(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value;
}

function badgeLabel(role: MarkRole, buy: boolean): string {
  switch (role) {
    case "dev":
      return buy ? "Dev Buy" : "Dev Sell";
    case "mine":
      return buy ? "My Buy" : "My Sell";
    case "sniper":
      return buy ? "Sniper Buy" : "Sniper Sell";
    case "bundler":
      return buy ? "Bundler Buy" : "Bundler Sell";
    case "whale":
      return buy ? "Whale Buy" : "Whale Sell";
  }
}

function emptyFlow(): CandleFlow {
  return {
    dev: { bought: 0, sold: 0 },
    mine: { bought: 0, sold: 0 },
    sniper: { bought: 0, sold: 0 },
    bundler: { bought: 0, sold: 0 },
    whale: { bought: 0, sold: 0 },
  };
}

function sameLines(a: ChartLine[], b: ChartLine[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    if (x.id !== y.id || x.price !== y.price || x.title !== y.title || x.color !== y.color || x.style !== y.style) {
      return false;
    }
  }
  return true;
}

function axisPillForLine(id: string): { visible: boolean; bg?: string; text?: string } {
  if (id === "my-avg-buy" || id === "myAvgBuy") {
    return { visible: true, bg: "#15803d", text: "#f7f4f3" };
  }
  if (id === "top-holders-avg-buy" || id === "topHoldersAvgBuy") {
    return { visible: true, bg: "#0f766e", text: "#f7f4f3" };
  }
  if (id === "top-holders-avg-sell" || id === "topHoldersAvgSell") {
    return { visible: true, bg: "#991b1b", text: "#f7f4f3" };
  }
  return { visible: false };
}

function cloneDrawings(items: readonly DrawingObject[]): DrawingObject[] {
  return items.map((item) => ({
    ...item,
    points: item.points.map((pt) => ({ time: pt.time, price: pt.price })),
  }));
}

function createDrawingId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `d-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable;
}

function sameHoveredMark(a: HoveredBubbleMark | null, b: HoveredBubbleMark | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.mark.time === b.mark.time &&
    a.mark.buy === b.mark.buy &&
    a.mark.role === b.mark.role &&
    a.mark.at === b.mark.at &&
    a.extraCount === b.extraCount &&
    Math.round(a.x) === Math.round(b.x) &&
    Math.round(a.y) === Math.round(b.y)
  );
}

/** Writes a value of this cut the way the rest of the site does. */
function writer({ what, unit }: Cut): (n: number) => string {
  if (what === "cap") return unit === "usd" ? dollars : amount;
  return (n) => price(n, unit === "usd" ? "$" : "");
}

const SMALL = "₀₁₂₃₄₅₆₇₈₉";
const UNITS = ["", "K", "M", "B", "T"];

/** The same with as many digits as it takes to tell values apart that are `gap` away from each other. */
function finely(n: number, { what, unit }: Cut, gap: number): string {
  const step = what === "cap" ? Math.min(Math.max(Math.floor(Math.log10(n) / 3), 0), 4) : 0;
  const places = Math.min(Math.max(Math.ceil(-Math.log10(gap / 1000 ** step) - 1e-6), 0), 20);
  const text = (n / 1000 ** step)
    .toFixed(places)
    .replace(/^0\.(0{4,})(?=[1-9])/, (_, zeros: string) => `0.0${[...String(zeros.length)].map((d) => SMALL[+d]).join("")}`);
  return `${unit === "usd" ? "$" : ""}${text}${UNITS[step]}`;
}

/** Open, high, low and close. A large market cap hardly moves in a short candle: then it gets the digits that do. */
export function ends({ open, high, low, close }: Candle, cut: Cut): string[] {
  const values = [open, high, low, close];
  const usual = values.map(writer(cut));
  if (new Set(usual).size > 1 || high === low) return usual;
  return values.map((n) => finely(n, cut, Math.max((high - low) / 2, high * 1e-6)));
}

/** Formats remaining seconds in the current bar as MM:SS or HH:MM:SS. */
function formatBarCountdown(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hrs > 0) {
    return `${String(hrs).padStart(2, "0")}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  }
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

/** The chart itself, outside of React. `remove` takes everything with it. */
export class Drawing {
  /** What the page around it shows: hovered candle flow, scroll position, active cut, drawing tools, alerts, and indicators. */
  readonly view = createStore<ChartView>({
    look: null,
    away: false,
    maxHigh: null,
    cut: null,
    tool: "cursor",
    magnet: false,
    drawingsHidden: false,
    drawingCount: 0,
    alertCount: 0,
    selectedDrawingId: null,
    canUndo: false,
    canRedo: false,
    hoveredMark: null,
    autoScale: true,
    countdown: null,
    indicators: {},
    triggeredAlert: null,
  });
  /** Called when somebody comes near the oldest candle that is here. */
  edge: () => void = () => {};
  cut: Cut | null = null;

  private readonly library: Library;
  private readonly chart: IChartApi;
  private readonly bodies: ISeriesApi<"Candlestick">;
  private readonly lineSeries: ISeriesApi<"Area">;
  private readonly volumes: ISeriesApi<"Histogram">;
  private readonly markers: MarkersPrimitive;
  private readonly drawings: DrawingsPrimitive;
  private readonly lineStyles: typeof LineStyle;
  private readonly ticker: Ticker;
  private readonly gone = new AbortController();
  private readonly indicatorSeries = new Map<IndicatorSeriesKey, ISeriesApi<"Line">>();
  private readonly countdownTimer: ReturnType<typeof setInterval>;

  private candles: Candle[] = [];
  private haCandles: Candle[] = [];
  private events: ChartMarkEvent[] = [];
  private traded = new Map<number, CandleFlow>();
  private priceLines: IPriceLine[] = [];
  private desiredLines: ChartLine[] = [];
  private renderedLines: ChartLine[] = [];
  private lastNarrowLines: boolean | null = null;
  private pointed: number | null = null;
  private hoveredMark: HoveredBubbleMark | null = null;
  /** How far two marks of the axis are apart, where the usual digits do not show it. */
  private gap: number | null = null;
  private wild = 5;
  /** Seconds added to every time, so that days begin at midnight here and not in Greenwich. */
  private shift = 0;
  private touched = false;
  private pressed = false;
  private clickOrigin: { x: number; y: number } | null = null;

  // Display, style, scale, and indicator preferences
  private chartStyle: ChartStyle = "candles";
  private indicatorPrefs: IndicatorPrefs = { ...DEFAULT_INDICATORS };
  private scaleLog = false;
  private scalePercent = false;
  private autoScaleOn = true;
  private showVolume = true;
  private showGrid = true;
  private showWatermark = true;
  private hideAll = false;
  private tickerText = "";
  private activePriceFormatter: (n: number) => string = (n) => dollars(n);

  // Drawing & price-alert state
  private mint = "";
  private drawingScope = "";
  private tool: DrawTool = "cursor";
  private magnet = false;
  private drawingsHidden = false;
  private drawingItems: DrawingObject[] = [];
  private draft: DrawingObject | null = null;
  private selectedDrawingId: string | null = null;
  private undoStack: DrawingObject[][] = [];
  private redoStack: DrawingObject[][] = [];

  constructor(library: Library, private readonly box: HTMLElement) {
    this.library = library;
    const {
      createChart,
      CandlestickSeries,
      AreaSeries,
      HistogramSeries,
      ColorType,
      CrosshairMode,
      LineStyle,
    } = library;
    this.lineStyles = LineStyle;

    const fontFamily = getComputedStyle(box).fontFamily;
    const hair = { color: GRID_COLOR, visible: true };
    const cross = {
      color: "rgba(255, 255, 255, 0.34)",
      width: 1,
      style: LineStyle.Dashed,
      labelBackgroundColor: "#2b2b2e",
    } as const;

    this.chart = createChart(box, {
      autoSize: true,
      layout: {
        background: { type: ColorType.Solid, color: "#0d0d0e" },
        textColor: "rgba(255, 255, 255, 0.62)",
        fontSize: 12,
        fontFamily,
        attributionLogo: true,
      },
      grid: { vertLines: hair, horzLines: hair },
      crosshair: { mode: CrosshairMode.Normal, vertLine: cross, horzLine: cross },
      rightPriceScale: {
        borderColor: "rgba(255, 255, 255, 0.1)",
        scaleMargins: { top: 0.14, bottom: 0.20 },
        entireTextOnly: true,
      },
      timeScale: {
        borderColor: "rgba(255, 255, 255, 0.1)",
        minBarSpacing: 0.8,
        maxBarSpacing: 60,
        allowBoldLabels: false,
      },
      // A finger that moves up or down scrolls the page.
      handleScroll: { vertTouchDrag: false },
      localization: { locale: "en-US" },
    });

    this.volumes = this.chart.addSeries(HistogramSeries, {
      priceScaleId: "",
      lastValueVisible: false,
      priceLineVisible: false,
      priceFormat: { type: "volume" },
    });
    this.volumes.priceScale().applyOptions({ scaleMargins: { top: 0.83, bottom: 0 } });

    this.bodies = this.chart.addSeries(CandlestickSeries, {
      upColor: UP,
      downColor: DOWN,
      wickUpColor: UP,
      wickDownColor: DOWN,
      borderVisible: false,
      priceLineStyle: LineStyle.Dashed,
      priceLineWidth: 1,
      autoscaleInfoProvider: (usual: () => AutoscaleInfo | null) => this.room(usual()),
    });

    // Secondary Area series rendered cleanly on top when chartStyle === "line" while `bodies` keeps primitives anchored.
    this.lineSeries = this.chart.addSeries(AreaSeries, {
      visible: false,
      lineColor: "#e32433",
      topColor: "rgba(227, 36, 51, 0.22)",
      bottomColor: "rgba(227, 36, 51, 0.01)",
      lineWidth: 2,
      priceLineVisible: false,
      lastValueVisible: false,
      priceLineStyle: LineStyle.Dashed,
      priceLineWidth: 1,
      priceLineColor: "#e32433",
      crosshairMarkerVisible: true,
      crosshairMarkerRadius: 4,
      crosshairMarkerBorderColor: "#f7f4f3",
      crosshairMarkerBackgroundColor: "#e32433",
      autoscaleInfoProvider: () => null,
    });

    this.markers = new MarkersPrimitive(fontFamily);
    this.bodies.attachPrimitive(this.markers);

    this.drawings = new DrawingsPrimitive();
    this.bodies.attachPrimitive(this.drawings);

    this.ticker = new Ticker(getComputedStyle(box).getPropertyValue("--font-headline") || "sans-serif");
    this.chart.panes()[0].attachPrimitive(this.ticker);

    this.chart.subscribeCrosshairMove(({ logical, point }) => {
      const at = point && logical !== undefined && this.candles[logical] ? logical : null;
      if (at !== this.pointed) {
        this.pointed = at;
        this.look();
      }
      this.updateHoveredMark(point ? point.x : null, point ? point.y : null);
    });

    const scale = this.chart.timeScale();
    scale.subscribeVisibleLogicalRangeChange((range) => {
      if (!range || !this.candles.length) return;
      if (range.from < NEAR) this.edge();
      const away = range.to < this.candles.length - 1;
      if (away !== this.view.get().away) this.view.set({ away });
    });
    scale.subscribeSizeChange(() => (this.touched ? this.fit() : this.home()));
    this.fit();

    this.attachInteractions();
    this.countdownTimer = setInterval(() => this.updateCountdown(), 1_000);
  }

  remove() {
    clearInterval(this.countdownTimer);
    this.gone.abort();
    this.box.style.cursor = "";
    this.edge = () => {};
    this.clearPriceLines();
    this.desiredLines = [];
    this.bodies.detachPrimitive(this.markers);
    this.bodies.detachPrimitive(this.drawings);
    this.indicatorSeries.clear();
    this.chart.remove();
  }

  /** How many candles there are, if they are as long as those of this cut. */
  holds(cut: Cut): number {
    return this.cut?.step === cut.step ? this.candles.length : 0;
  }

  /** Whether the view ends near the oldest candle. */
  get near(): boolean {
    const range = this.chart.timeScale().getVisibleLogicalRange();
    return !!range && range.from < NEAR;
  }

  /** Shows another track. The view stays where it is as long as the candles are of the same length. */
  show({ cut, candles }: Track) {
    const stays = this.holds(cut) > 0;
    const pointed = this.pointed === null ? undefined : this.candles[this.pointed]?.time;
    const at = stays && pointed !== undefined ? indexAt(candles, pointed) : -1;
    this.pointed = at >= 0 && candles[at].time === pointed ? at : null;
    this.cut = cut;
    this.candles = candles;
    this.gap = null;
    this.shift = cut.step === "1d" ? 0 : -new Date().getTimezoneOffset() * 60;

    const last = candles.at(-1)?.close ?? 1;
    const digits = Math.min(Math.max(Math.ceil(-Math.log10(Math.max(last, 1e-18))) + 5, 2), 20);
    const write = writer(cut);
    const formatter = (n: number) => (this.gap && n > 0 ? finely(n, cut, this.gap / 10) : write(Math.max(n, 0)));
    this.activePriceFormatter = formatter;
    this.drawings.setFormatter(formatter);

    const priceFormat: PriceFormatCustom = {
      type: "custom",
      minMove: 10 ** -digits,
      base: 10 ** digits,
      formatter,
      tickmarksFormatter: (values: number[]) => this.marks(values, cut),
    };
    this.bodies.applyOptions({ priceFormat });
    this.lineSeries.applyOptions({ priceFormat });
    this.chart.timeScale().applyOptions({
      timeVisible: cut.step !== "1d",
      secondsVisible: lasts(cut.step) < 60,
    });

    this.reloadDrawingsForScope();

    if (!stays) {
      this.volumes.setData([]);
      this.autoScaleOn = true;
      this.chart.priceScale("right").setAutoScale(true);
      this.view.set({ autoScale: true });
    }

    this.fill();
    this.syncDrawingsTimeContext();
    this.syncDrawingsToPrimitive();
    this.syncIndicators();
    if (!stays) this.home();
    this.syncPriceLines(true);
    this.mark();
    this.checkAlerts(candles.length ? [candles[candles.length - 1]] : []);
    this.updateCountdown();
    this.look();
  }

  /** Nothing to show. */
  clear() {
    this.cut = null;
    this.candles = [];
    this.haCandles = [];
    this.pointed = null;
    this.draft = null;
    this.updateHoveredMark(null, null);
    this.clearPriceLines();
    this.fill();
    this.syncDrawingsTimeContext();
    this.syncDrawingsToPrimitive();
    this.syncIndicators();
    this.mark();
    this.updateCountdown();
    this.look();
  }

  /** Takes the newest candles in, one by one, so that the view does not move. */
  add({ candles }: Track, fresh: Candle[]) {
    const scale = this.chart.timeScale();
    let hole = false;
    let earliestChanged = candles.length;

    for (const candle of fresh) {
      const last = candles.at(-1);
      if (!last || candle.time > last.time) {
        const idx = candles.length;
        if (idx < earliestChanged) earliestChanged = idx;
        candles.push(candle);
        // The view goes along once the last candle is as near to the right edge as it is meant to be, and not before.
        const goes = scale.scrollPosition() <= AHEAD && !this.pressed;
        if (goes !== scale.options().shiftVisibleRangeOnNewBar) {
          scale.applyOptions({ shiftVisibleRangeOnNewBar: goes });
        }
        if (this.chartStyle !== "heikin") {
          this.bodies.update(this.body(candle));
        }
        if (this.chartStyle === "line") {
          this.lineSeries.update(this.areaPoint(candle));
        }
        this.volumes.update(this.volume(candle));
        continue;
      }

      const at = indexAt(candles, candle.time);
      const had = candles[at];
      if (had?.time !== candle.time) {
        candles.splice(at + 1, 0, candle);
        hole = true;
      } else if (
        had.close !== candle.close ||
        had.volume !== candle.volume ||
        had.high !== candle.high ||
        had.low !== candle.low ||
        had.open !== candle.open
      ) {
        candles[at] = candle;
        if (at < earliestChanged) earliestChanged = at;
        const late = at < candles.length - 1;
        if (!hole) {
          if (this.chartStyle !== "heikin") {
            this.bodies.update(this.body(candle), late);
          }
          if (this.chartStyle === "line") {
            this.lineSeries.update(this.areaPoint(candle), late);
          }
          this.volumes.update(this.volume(candle), late);
        }
      }
    }

    if (hole) {
      this.fill();
    } else if (this.chartStyle === "heikin" && earliestChanged < candles.length) {
      this.syncHeikinIncremental(earliestChanged);
    }

    this.syncDrawingsTimeContext();
    this.syncIndicators();
    this.mark();
    this.checkAlerts(fresh);
    this.updateCountdown();
    this.look();
  }

  /** Takes older candles in at the front. The library counts the view from the right, so it stays where it is. */
  dig({ candles }: Track, older: Candle[]) {
    if (!older.length) return;
    candles.unshift(...older);
    if (this.pointed !== null) this.pointed += older.length;
    this.fill();
    this.syncDrawingsTimeContext();
    this.syncIndicators();
    this.mark();
    this.look();
  }

  /** Back to the newest candle, balancing both young coins and established history cleanly. */
  home() {
    this.fit();
    if (!this.candles.length || !this.box.clientWidth) return;
    this.touched = false;
    const wide = Math.max(this.box.clientWidth - this.chart.priceScale("right").width(), 120);
    const count = this.candles.length;

    let space: number;
    let to: number;
    if (count < 16) {
      space = clamp(wide / Math.max(count + 10, 18), 14, 28);
      const room = wide / space;
      to = count - 1 + Math.max(6, Math.min(12, Math.round(room * 0.22)));
      this.autoScaleOn = true;
      this.chart.priceScale("right").setAutoScale(true);
      this.view.set({ autoScale: true });
      this.chart.timeScale().setVisibleLogicalRange({ from: to - room, to });
      return;
    }

    space = clamp(wide / Math.min(count + 12, 85), 6.5, 16);
    const room = wide / space;
    to = count - 1 + AHEAD;
    this.autoScaleOn = true;
    this.chart.priceScale("right").setAutoScale(true);
    this.view.set({ autoScale: true });
    this.chart.timeScale().setVisibleLogicalRange({ from: to - room, to });
  }

  /** Jumps directly to candle index 0 so traders can inspect launch / Block-0 action. */
  firstCandle() {
    this.fit();
    if (!this.candles.length) return;
    this.touched = true;
    this.autoScaleOn = true;
    this.chart.priceScale("right").setAutoScale(true);
    this.view.set({ autoScale: true });
    this.chart.timeScale().setVisibleLogicalRange({
      from: -2,
      to: Math.min(Math.max(40, this.candles.length), 90),
    });
  }

  logarithmic(on: boolean) {
    this.setScaleMode({ log: on, autoScale: true });
  }

  /** The coin's ticker, large and quiet behind the candles. */
  name(ticker: string) {
    this.tickerText = ticker;
    this.ticker.write(this.showWatermark ? ticker : "");
  }

  /** Replaces all horizontal price lines on the candlestick series. */
  setPriceLines(lines: ChartLine[]) {
    this.desiredLines = lines.filter((line) => Number.isFinite(line.price) && line.price > 0);
    this.syncPriceLines();
  }

  /** Replaces all role-tagged trade marker events on the chart. */
  setEvents(events: ChartMarkEvent[]) {
    this.events = events;
    this.mark();
    this.look();
  }

  /** Backward-compatible creator trade markers helper. */
  made(own: Own[]) {
    this.setEvents(own.map((item) => ({ ...item, role: "dev" as const })));
  }

  /** Binds the active mint so persisted drawings and alerts stay scoped per token + display mode. */
  setMint(mint: string) {
    if (this.mint === mint) return;
    this.mint = mint;
    this.drawingScope = "";
    this.reloadDrawingsForScope();
    this.syncDrawingsToPrimitive();
  }

  /** Switches visual representation between standard candles, hollow candles, Heikin Ashi, and area line. */
  setChartStyle(style: ChartStyle) {
    if (this.chartStyle === style) return;
    const prev = this.chartStyle;
    this.chartStyle = style;
    this.applyChartStyleOptions();
    if (prev === "heikin" || style === "heikin" || prev === "line" || style === "line") {
      this.fill();
    }
  }

  /** Updates active technical indicator overlays (EMA 9/20/50, VWAP, Bollinger Bands). */
  setIndicators(prefs: IndicatorPrefs) {
    this.indicatorPrefs = { ...prefs };
    this.syncIndicators();
    this.look();
  }

  /** Configures right price scale mode: Normal (0), Logarithmic (1), Percentage (2), and Auto-Scale. */
  setScaleMode(opts: { log?: boolean; percent?: boolean; autoScale?: boolean }) {
    if (opts.percent !== undefined) {
      this.scalePercent = opts.percent;
      if (opts.percent) this.scaleLog = false;
    }
    if (opts.log !== undefined) {
      this.scaleLog = opts.log;
      if (opts.log) this.scalePercent = false;
    }
    if (opts.autoScale !== undefined) {
      this.autoScaleOn = opts.autoScale;
    }

    const mode = this.scalePercent ? 2 : this.scaleLog ? 1 : 0;
    this.wild = this.scaleLog ? 100 : 5;
    this.chart.priceScale("right").applyOptions({ mode, autoScale: this.autoScaleOn });
    if (this.autoScaleOn) {
      this.chart.priceScale("right").setAutoScale(true);
    }
    this.view.set({ autoScale: this.autoScaleOn });
  }

  /** Zooms the visible horizontal window to the last `seconds` of market action or fits all loaded candles. */
  setRangeWindow(seconds: number | "all") {
    this.fit();
    if (!this.candles.length || !this.cut) return;
    this.touched = true;
    this.autoScaleOn = true;
    this.chart.priceScale("right").setAutoScale(true);
    this.view.set({ autoScale: true });

    const lastIdx = this.candles.length - 1;
    if (seconds === "all") {
      const rightPad = Math.max(4, Math.min(AHEAD, Math.round(this.candles.length * 0.06)));
      this.chart.timeScale().setVisibleLogicalRange({
        from: -2,
        to: lastIdx + rightPad,
      });
      return;
    }

    if (!Number.isFinite(seconds) || seconds <= 0) return;
    const cutoff = this.candles[lastIdx].time - seconds;
    const byTime = Math.max(0, indexAt(this.candles, cutoff));
    const from = Math.min(byTime, Math.max(0, lastIdx - 5));
    const span = Math.max(lastIdx - from + 1, 6);
    const rightPad = Math.max(3, Math.min(AHEAD, Math.round(span * 0.12)));
    this.chart.timeScale().setVisibleLogicalRange({
      from: from - 1,
      to: lastIdx + rightPad,
    });
  }

  /** Toggles canvas volume bars, background gridlines, ticker watermark, and the 1-click hide-all overlay mode. */
  setDisplayOptions(opts: {
    showVolume?: boolean;
    showGrid?: boolean;
    showWatermark?: boolean;
    hideAll?: boolean;
  }) {
    if (opts.showVolume !== undefined && opts.showVolume !== this.showVolume) {
      this.showVolume = opts.showVolume;
      this.volumes.applyOptions({ visible: this.showVolume });
      this.fit();
    }

    if (opts.showGrid !== undefined && opts.showGrid !== this.showGrid) {
      this.showGrid = opts.showGrid;
      const line = { visible: this.showGrid, color: GRID_COLOR };
      this.chart.applyOptions({ grid: { vertLines: line, horzLines: line } });
    }

    if (opts.showWatermark !== undefined && opts.showWatermark !== this.showWatermark) {
      this.showWatermark = opts.showWatermark;
      this.ticker.write(this.showWatermark ? this.tickerText : "");
    }

    if (opts.hideAll !== undefined && opts.hideAll !== this.hideAll) {
      this.hideAll = opts.hideAll;
      this.markers.setVisible(!this.hideAll);
      if (this.hideAll) {
        this.updateHoveredMark(null, null);
      }
      this.syncPriceLines(true);
    }
  }

  setTool(tool: DrawTool) {
    if (this.tool === tool && !this.draft) return;
    this.tool = tool;
    this.draft = null;
    this.drawings.setDraft(null, this.shift);
    this.box.style.cursor = tool === "cursor" ? "" : "crosshair";
    if (tool !== "cursor") {
      this.updateHoveredMark(null, null);
      if (this.drawingsHidden) {
        this.drawingsHidden = false;
        this.drawings.setDrawings(this.drawingItems, false, this.shift);
      }
    }
    this.publishDrawingView();
  }

  setMagnet(on: boolean) {
    if (this.magnet === on) return;
    this.magnet = on;
    this.view.set({ magnet: on });
  }

  setDrawingsHidden(hidden: boolean) {
    if (this.drawingsHidden === hidden) return;
    this.drawingsHidden = hidden;
    if (hidden) {
      this.draft = null;
      this.selectedDrawingId = null;
      this.drawings.setDraft(null, this.shift);
      this.drawings.setSelected(null);
    }
    this.drawings.setDrawings(this.drawingItems, this.drawingsHidden, this.shift);
    this.publishDrawingView();
  }

  undoDrawing() {
    const previous = this.undoStack.pop();
    if (!previous) return;
    this.redoStack.push(cloneDrawings(this.drawingItems));
    if (this.redoStack.length > MAX_HISTORY) this.redoStack.shift();
    this.drawingItems = previous;
    if (this.selectedDrawingId && !this.drawingItems.some((item) => item.id === this.selectedDrawingId)) {
      this.selectedDrawingId = null;
    }
    this.persistDrawings();
    this.syncDrawingsToPrimitive();
  }

  redoDrawing() {
    const next = this.redoStack.pop();
    if (!next) return;
    this.undoStack.push(cloneDrawings(this.drawingItems));
    if (this.undoStack.length > MAX_HISTORY) this.undoStack.shift();
    this.drawingItems = next;
    if (this.selectedDrawingId && !this.drawingItems.some((item) => item.id === this.selectedDrawingId)) {
      this.selectedDrawingId = null;
    }
    this.persistDrawings();
    this.syncDrawingsToPrimitive();
  }

  deleteSelectedDrawing() {
    if (!this.selectedDrawingId) return;
    const idx = this.drawingItems.findIndex((item) => item.id === this.selectedDrawingId);
    if (idx < 0) {
      this.selectedDrawingId = null;
      this.syncDrawingsToPrimitive();
      return;
    }
    this.pushUndoSnapshot();
    this.drawingItems = this.drawingItems.filter((item) => item.id !== this.selectedDrawingId);
    this.selectedDrawingId = null;
    this.persistDrawings();
    this.syncDrawingsToPrimitive();
  }

  clearDrawings() {
    if (!this.drawingItems.length && !this.draft) return;
    if (this.drawingItems.length) {
      this.pushUndoSnapshot();
    }
    this.drawingItems = [];
    this.draft = null;
    this.selectedDrawingId = null;
    this.drawings.setDraft(null, this.shift);
    this.persistDrawings();
    this.syncDrawingsToPrimitive();
  }

  dismissAlert() {
    if (this.view.get().triggeredAlert !== null) {
      this.view.set({ triggeredAlert: null });
    }
  }

  /** Arms the alert tool when called without an offset, or drops an alert at `lastClose * (1 + pctOffset)`. */
  addAlertAtLatest(pctOffset?: number) {
    if (pctOffset === undefined) {
      this.setTool("alert");
      return;
    }
    const latest = this.candles.at(-1);
    if (!latest || !Number.isFinite(pctOffset)) return;
    const targetPrice = Math.max(latest.close * (1 + pctOffset), 1e-18);
    const alertObj: DrawingObject = {
      id: createDrawingId(),
      kind: "alert",
      points: [{ time: latest.time, price: targetPrice }],
      direction: targetPrice >= latest.close ? "above" : "below",
      triggered: false,
    };
    this.commitDrawing(alertObj);
  }

  /** Captures a crisp PNG snapshot stamped with a bottom-right `bloodclient.app` badge.
   *  Returns the PNG data URL; when `label` is provided, also triggers a direct browser download. */
  capturePng(label?: string): string | null {
    try {
      const shot = this.chart.takeScreenshot(true, false);
      const canvas = document.createElement("canvas");
      canvas.width = shot.width;
      canvas.height = shot.height;
      const ctx = canvas.getContext("2d");
      if (!ctx) return null;

      ctx.fillStyle = "#0d0d0e";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(shot, 0, 0);

      const dpr = Math.max(1, shot.width / Math.max(1, this.box.clientWidth));
      const padX = Math.round(10 * dpr);
      const padY = Math.round(6 * dpr);
      const fontSize = Math.round(11 * dpr);
      const badgeText = this.tickerText ? `${this.tickerText} · bloodclient.app` : "bloodclient.app";

      ctx.save();
      ctx.font = `600 ${fontSize}px ${getComputedStyle(this.box).fontFamily || "sans-serif"}`;
      const textW = Math.ceil(ctx.measureText(badgeText).width);
      const dotR = Math.round(3 * dpr);
      const dotGap = Math.round(7 * dpr);
      const boxW = padX * 2 + dotR * 2 + dotGap + textW;
      const boxH = Math.round(24 * dpr);
      const rightAxisW = Math.round(this.chart.priceScale("right").width() * dpr);
      const timeAxisH = Math.round(this.chart.timeScale().height() * dpr);
      const margin = Math.round(10 * dpr);
      const bx = Math.max(margin, canvas.width - rightAxisW - boxW - margin);
      const by = Math.max(margin, canvas.height - timeAxisH - boxH - margin);
      const radius = Math.round(6 * dpr);

      ctx.beginPath();
      ctx.moveTo(bx + radius, by);
      ctx.lineTo(bx + boxW - radius, by);
      ctx.arcTo(bx + boxW, by, bx + boxW, by + radius, radius);
      ctx.lineTo(bx + boxW, by + boxH - radius);
      ctx.arcTo(bx + boxW, by + boxH, bx + boxW - radius, by + boxH, radius);
      ctx.lineTo(bx + radius, by + boxH);
      ctx.arcTo(bx, by + boxH, bx, by + boxH - radius, radius);
      ctx.lineTo(bx, by + radius);
      ctx.arcTo(bx, by, bx + radius, by, radius);
      ctx.closePath();

      ctx.fillStyle = "rgba(13, 13, 14, 0.88)";
      ctx.fill();
      ctx.lineWidth = Math.max(1, dpr);
      ctx.strokeStyle = "rgba(211, 32, 43, 0.55)";
      ctx.stroke();

      ctx.beginPath();
      ctx.arc(bx + padX + dotR, by + boxH / 2, dotR, 0, Math.PI * 2);
      ctx.fillStyle = "#d3202b";
      ctx.fill();

      ctx.fillStyle = "#f7f4f3";
      ctx.textAlign = "left";
      ctx.textBaseline = "middle";
      ctx.fillText(badgeText, bx + padX + dotR * 2 + dotGap, by + boxH / 2 + 0.5 * dpr);
      ctx.restore();

      const dataUrl = canvas.toDataURL("image/png");
      if (label && label.trim()) {
        const link = document.createElement("a");
        const safe = label.trim().replace(/[^a-zA-Z0-9_-]/g, "");
        link.download = `blood-${safe || "chart"}-${this.cut?.step ?? "snap"}.png`;
        link.href = dataUrl;
        link.click();
      }
      return dataUrl;
    } catch {
      return null;
    }
  }

  /** Keeps candles, ATH line, and 20px trade marker medallions clear of the top legend and bottom axis/volume bars. */
  private fit() {
    const [wide, tall] = [this.box.clientWidth, this.box.clientHeight];
    if (!wide || !tall) return;
    const top = Math.min(Math.max(0.14, (wide < 520 ? 84 : 68) / tall), 0.30);
    const bottom = this.showVolume
      ? Math.min(Math.max(0.20, 64 / tall), 0.26)
      : Math.min(Math.max(0.14, 48 / tall), 0.22);
    this.chart.priceScale("right").applyOptions({
      scaleMargins: { top, bottom },
      minimumWidth: wide < 520 ? 66 : 74,
    });
    const narrow = wide < 500;
    if (this.lastNarrowLines !== narrow) {
      this.lastNarrowLines = narrow;
      this.syncPriceLines(true);
    }
  }

  private applyChartStyleOptions() {
    if (this.chartStyle === "line") {
      // Keep `bodies` visible with transparent colors so MarkersPrimitive, DrawingsPrimitive, and price lines stay anchored.
      this.bodies.applyOptions({
        upColor: TRANSPARENT,
        downColor: TRANSPARENT,
        wickUpColor: TRANSPARENT,
        wickDownColor: TRANSPARENT,
        borderVisible: false,
        lastValueVisible: false,
        priceLineVisible: false,
      });
      this.lineSeries.applyOptions({
        visible: true,
        lastValueVisible: true,
        priceLineVisible: true,
        priceLineStyle: this.lineStyles.Dashed,
        priceLineWidth: 1,
        priceLineColor: "#e32433",
      });
      return;
    }

    this.lineSeries.applyOptions({
      visible: false,
      lastValueVisible: false,
      priceLineVisible: false,
    });

    if (this.chartStyle === "hollow") {
      this.bodies.applyOptions({
        upColor: "#0d0d0e",
        downColor: "#e32433",
        borderVisible: true,
        borderUpColor: "#26c982",
        borderDownColor: "#e32433",
        wickUpColor: "#26c982",
        wickDownColor: "#e32433",
        lastValueVisible: true,
        priceLineVisible: true,
      });
      return;
    }

    this.bodies.applyOptions({
      upColor: UP,
      downColor: DOWN,
      wickUpColor: UP,
      wickDownColor: DOWN,
      borderVisible: false,
      lastValueVisible: true,
      priceLineVisible: true,
    });
  }

  private ensureIndicatorSeries(key: IndicatorSeriesKey): ISeriesApi<"Line"> {
    const existing = this.indicatorSeries.get(key);
    if (existing) return existing;

    const { LineSeries } = this.library;
    let color: string;
    let lineStyle = this.lineStyles.Solid;
    let lineWidth: 1 | 2 = 1;
    switch (key) {
      case "ema9":
        color = INDICATOR_META.ema9.color;
        lineWidth = 2;
        break;
      case "ema20":
        color = INDICATOR_META.ema20.color;
        break;
      case "ema50":
        color = INDICATOR_META.ema50.color;
        break;
      case "vwap":
        color = INDICATOR_META.vwap.color;
        lineStyle = this.lineStyles.Dashed;
        lineWidth = 2;
        break;
      case "bbUpper":
      case "bbLower":
        color = INDICATOR_META.bb.color;
        lineStyle = this.lineStyles.Dashed;
        break;
      case "bbMid":
        color = "rgba(113, 113, 122, 0.72)";
        lineStyle = this.lineStyles.Dotted;
        break;
    }

    const series = this.chart.addSeries(LineSeries, {
      color,
      lineWidth,
      lineStyle,
      priceLineVisible: false,
      lastValueVisible: false,
      crosshairMarkerVisible: false,
      autoscaleInfoProvider: () => null,
    });
    this.indicatorSeries.set(key, series);
    return series;
  }

  private setIndicatorData(key: IndicatorSeriesKey, enabled: boolean, points: IndicatorPoint[]) {
    if (!enabled) {
      const existing = this.indicatorSeries.get(key);
      if (existing) {
        existing.setData([]);
        existing.applyOptions({ visible: false });
      }
      return;
    }
    const series = this.ensureIndicatorSeries(key);
    const data: LineData[] = points.map((pt) => ({
      time: (pt.time + this.shift) as UTCTimestamp,
      value: pt.value,
    }));
    series.applyOptions({ visible: true });
    series.setData(data);
  }

  private syncIndicators() {
    const prefs = this.indicatorPrefs;
    const hasCandles = this.candles.length > 0;

    this.setIndicatorData("ema9", prefs.ema9, hasCandles && prefs.ema9 ? computeEma(this.candles, 9) : []);
    this.setIndicatorData("ema20", prefs.ema20, hasCandles && prefs.ema20 ? computeEma(this.candles, 20) : []);
    this.setIndicatorData("ema50", prefs.ema50, hasCandles && prefs.ema50 ? computeEma(this.candles, 50) : []);
    this.setIndicatorData("vwap", prefs.vwap, hasCandles && prefs.vwap ? computeVwap(this.candles) : []);

    if (prefs.bb && hasCandles) {
      const bb = computeBollinger(this.candles, 20, 2);
      this.setIndicatorData("bbUpper", true, bb.upper);
      this.setIndicatorData("bbMid", true, bb.mid);
      this.setIndicatorData("bbLower", true, bb.lower);
    } else {
      this.setIndicatorData("bbUpper", false, []);
      this.setIndicatorData("bbMid", false, []);
      this.setIndicatorData("bbLower", false, []);
    }
  }

  private resolveLineStyle(style: ChartLine["style"]): LineStyle {
    if (style === "solid") return this.lineStyles.Solid;
    if (style === "dotted") return this.lineStyles.Dotted;
    return this.lineStyles.Dashed;
  }

  private clearPriceLines() {
    for (const line of this.priceLines) {
      this.bodies.removePriceLine(line);
    }
    this.priceLines = [];
    this.renderedLines = [];
  }

  private syncPriceLines(force = false) {
    if (!this.candles.length || this.hideAll) {
      if (this.priceLines.length) this.clearPriceLines();
      return;
    }
    if (!force && sameLines(this.renderedLines, this.desiredLines)) return;
    this.clearPriceLines();
    const narrow = this.box.clientWidth > 0 && this.box.clientWidth < 500;
    this.lastNarrowLines = narrow;
    const latestClose = this.candles[this.candles.length - 1]?.close ?? 0;
    for (const line of this.desiredLines) {
      if (!Number.isFinite(line.price) || line.price <= 0) continue;
      const pill = axisPillForLine(line.id);
      const nearLivePrice = latestClose > 0 && Math.abs(line.price - latestClose) / latestClose < 0.08;
      const showAxisLabel = !narrow && pill.visible && !nearLivePrice;
      this.priceLines.push(
        this.bodies.createPriceLine({
          id: line.id,
          price: line.price,
          title: narrow ? "" : line.title,
          color: line.color,
          lineWidth: 1,
          lineStyle: this.resolveLineStyle(line.style),
          lineVisible: true,
          axisLabelVisible: showAxisLabel,
          ...(showAxisLabel && pill.bg ? { axisLabelColor: pill.bg } : {}),
          ...(showAxisLabel && pill.text ? { axisLabelTextColor: pill.text } : {}),
        }),
      );
    }
    this.renderedLines = this.desiredLines;
  }

  private peak(): number | null {
    if (!this.candles.length) return null;
    let max = 0;
    for (const candle of this.candles) {
      if (Number.isFinite(candle.high) && candle.high > max) max = candle.high;
    }
    return max > 0 ? max : null;
  }

  private body = ({ time, open, high, low, close }: Candle): CandlestickData => ({
    time: (time + this.shift) as UTCTimestamp,
    open,
    high,
    low,
    close,
  });

  private areaPoint = ({ time, close }: Candle): AreaData => ({
    time: (time + this.shift) as UTCTimestamp,
    value: close,
  });

  private volume = ({ time, open, close, volume }: Candle): HistogramData => ({
    time: (time + this.shift) as UTCTimestamp,
    value: volume,
    color: close >= open ? UP_FAINT : DOWN_FAINT,
  });

  private fill() {
    if (this.chartStyle === "heikin") {
      this.haCandles = toHeikinAshi(this.candles);
      this.bodies.setData(this.haCandles.map(this.body));
    } else {
      this.haCandles = [];
      this.bodies.setData(this.candles.map(this.body));
    }
    this.lineSeries.setData(this.chartStyle === "line" ? this.candles.map(this.areaPoint) : []);
    this.volumes.setData(this.candles.map(this.volume));
  }

  private syncHeikinIncremental(fromIndex: number) {
    if (fromIndex <= 0 || this.haCandles.length < fromIndex) {
      this.haCandles = toHeikinAshi(this.candles);
      this.bodies.setData(this.haCandles.map(this.body));
      return;
    }

    this.haCandles.length = fromIndex;
    let prev = this.haCandles[fromIndex - 1];
    for (let i = fromIndex; i < this.candles.length; i++) {
      const candle = this.candles[i];
      const haClose = (candle.open + candle.high + candle.low + candle.close) / 4;
      const haOpen = prev ? (prev.open + prev.close) / 2 : (candle.open + candle.close) / 2;
      const next: Candle = {
        time: candle.time,
        open: haOpen,
        high: Math.max(candle.high, haOpen, haClose),
        low: Math.min(candle.low, haOpen, haClose),
        close: haClose,
        volume: candle.volume,
      };
      this.haCandles.push(next);
      this.bodies.update(this.body(next), i < this.candles.length - 1);
      prev = next;
    }
  }

  /** The marks of the axis. Prices all get the same number of digits; market caps more of them only where two would look the same. */
  private marks(values: number[], cut: Cut): string[] {
    if (!this.candles.length) return values.map(() => "");
    const line = values.filter((n) => n > 0).sort((a, b) => a - b);
    const usual = values.map((n) => (n > 0 ? writer(cut)(n) : ""));
    const same = new Set(usual.filter(Boolean)).size < line.length;
    const gap = Math.min(...line.slice(1).map((n, i) => n - line[i]).filter((n) => n > 0));
    this.gap = same && Number.isFinite(gap) ? gap : null;
    const even = cut.what === "price" && line.length > 1 && line.at(-1)! / line[0] < 100;
    return this.gap || (even && Number.isFinite(gap)) ? values.map((n) => (n > 0 ? finely(n, cut, gap) : "")) : usual;
  }

  /** What the axis has to hold. Clamps extreme outlier wicks so candle bodies remain readable. */
  private room(usual: AutoscaleInfo | null): AutoscaleInfo | null {
    const range = this.chart.timeScale().getVisibleLogicalRange();
    const source = this.chartStyle === "heikin" && this.haCandles.length ? this.haCandles : this.candles;
    const found = range && bounds(source, range.from, range.to, this.wild);
    return found ? { ...usual, priceRange: { minValue: found.low, maxValue: found.high } } : usual;
  }

  /** Aggregates events per candle + role + side into crisp circular badges for MarkersPrimitive. */
  private mark() {
    this.traded.clear();
    if (!this.candles.length || !this.events.length) {
      this.markers.setMarks([], this.shift);
      this.markers.setVisible(!this.hideAll);
      this.updateHoveredMark(null, null);
      return;
    }

    type Bucket = { index: number; role: MarkRole; buy: boolean; usd: number; count: number; at: number };
    const seen = new Set<string>();
    const buckets = new Map<string, Bucket>();

    for (const event of this.events) {
      const dedupeKey = `${event.role}:${event.id}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);

      const index = indexAt(this.candles, event.at / 1000);
      if (index < 0) continue;

      const usd = Number.isFinite(event.usd) && event.usd > 0 ? event.usd : 0;
      let flow = this.traded.get(index);
      if (!flow) {
        flow = emptyFlow();
        this.traded.set(index, flow);
      }
      flow[event.role][event.buy ? "bought" : "sold"] += usd;

      const key = `${index}:${event.role}:${event.buy ? "b" : "s"}`;
      const existing = buckets.get(key);
      if (existing) {
        existing.usd += usd;
        existing.count += 1;
        if (event.at > existing.at) existing.at = event.at;
      } else {
        buckets.set(key, { index, role: event.role, buy: event.buy, usd, count: 1, at: event.at });
      }
    }

    const regular: Bucket[] = [];
    const whales: Bucket[] = [];
    for (const bucket of buckets.values()) {
      if (bucket.role === "whale") whales.push(bucket);
      else regular.push(bucket);
    }

    // Keep only the top N largest whale candle-sides so whale badges stay legible.
    whales.sort((a, b) => b.usd - a.usd || a.index - b.index);
    const chosen = [...regular, ...whales.slice(0, MAX_WHALE_MARKERS)];
    chosen.sort(
      (a, b) => a.index - b.index || ROLE_ORDER[a.role] - ROLE_ORDER[b.role] || (a.buy === b.buy ? 0 : a.buy ? -1 : 1),
    );

    const bubbleMarks: BubbleMark[] = chosen.map(({ index, role, buy, usd, count, at }) => {
      const candle = this.candles[index];
      return {
        time: candle.time,
        low: candle.low,
        high: candle.high,
        close: candle.close,
        buy,
        role,
        usd,
        count,
        label: badgeLabel(role, buy),
        at,
      };
    });

    this.markers.setMarks(bubbleMarks, this.shift);
    this.markers.setVisible(!this.hideAll);
  }

  private updateHoveredMark(x: number | null, y: number | null) {
    let next: HoveredBubbleMark | null = null;
    if (x !== null && y !== null && !this.hideAll && this.tool === "cursor") {
      const hit = this.markers.hitTest(x, y);
      if (hit) {
        next = {
          mark: hit.mark,
          x: hit.x,
          y: hit.y,
          extraCount: hit.extraCount,
        };
      }
    }
    if (sameHoveredMark(this.hoveredMark, next)) return;
    this.hoveredMark = next;
    this.markers.setHovered(next?.mark ?? null);
    this.view.set({ hoveredMark: next });
  }

  private look() {
    const at = this.pointed ?? this.candles.length - 1;
    const candle = this.candles[at];
    const flow = this.traded.get(at) ?? emptyFlow();
    const maxHigh = this.peak();
    const look: Look | null =
      candle && this.cut
        ? { cut: this.cut, candle, bought: flow.dev.bought, sold: flow.dev.sold, flow }
        : null;
    const indicators = candle ? computeIndicatorSnapshot(this.candles, at, this.indicatorPrefs) : {};
    this.view.set({ look, maxHigh, cut: this.cut, indicators });
  }

  private updateCountdown() {
    let next: string | null = null;
    if (this.cut && this.candles.length) {
      const stepSec = lasts(this.cut.step);
      const nowSec = Math.floor(Date.now() / 1000);
      const barEnd = (Math.floor(nowSec / stepSec) + 1) * stepSec;
      next = formatBarCountdown(barEnd - nowSec);
    }
    if (next !== this.view.get().countdown) {
      this.view.set({ countdown: next });
    }
  }

  private syncDrawingsTimeContext() {
    if (!this.candles.length || !this.cut) {
      this.drawings.setTimeContext(null);
      return;
    }
    this.drawings.setTimeContext({
      firstTime: this.candles[0].time,
      lastTime: this.candles[this.candles.length - 1].time,
      stepSec: lasts(this.cut.step),
      count: this.candles.length,
      times: this.candles.map((c) => c.time),
    });
  }

  private reloadDrawingsForScope() {
    const nextScope = this.cut ? `${this.cut.what}:${this.cut.unit}` : "";
    if (!this.mint || !nextScope) {
      if (this.drawingScope) {
        this.drawingScope = "";
        this.drawingItems = [];
        this.draft = null;
        this.selectedDrawingId = null;
        this.undoStack = [];
        this.redoStack = [];
      }
      return;
    }
    if (nextScope === this.drawingScope) return;
    this.drawingScope = nextScope;
    this.drawingItems = loadDrawings(this.mint, nextScope);
    this.draft = null;
    this.selectedDrawingId = null;
    this.undoStack = [];
    this.redoStack = [];
  }

  private persistDrawings() {
    if (!this.mint || !this.drawingScope) return;
    saveDrawings(this.mint, this.drawingScope, this.drawingItems);
  }

  private pushUndoSnapshot() {
    this.undoStack.push(cloneDrawings(this.drawingItems));
    if (this.undoStack.length > MAX_HISTORY) this.undoStack.shift();
    this.redoStack = [];
  }

  private syncDrawingsToPrimitive() {
    this.drawings.setDrawings(this.drawingItems, this.drawingsHidden, this.shift);
    this.drawings.setDraft(this.draft, this.shift);
    this.drawings.setSelected(this.selectedDrawingId);
    this.publishDrawingView();
  }

  private publishDrawingView() {
    let alertCount = 0;
    for (const item of this.drawingItems) {
      if (item.kind === "alert" && !item.triggered) alertCount += 1;
    }
    this.view.set({
      tool: this.tool,
      magnet: this.magnet,
      drawingsHidden: this.drawingsHidden,
      drawingCount: this.drawingItems.length,
      alertCount,
      selectedDrawingId: this.selectedDrawingId,
      canUndo: this.undoStack.length > 0,
      canRedo: this.redoStack.length > 0,
    });
  }

  private commitDrawing(item: DrawingObject) {
    this.pushUndoSnapshot();
    this.drawingItems = [...this.drawingItems, item];
    this.draft = null;
    this.tool = "cursor";
    this.box.style.cursor = "";
    this.persistDrawings();
    this.syncDrawingsToPrimitive();
  }

  private checkAlerts(candidates: readonly Candle[]) {
    if (!candidates.length || !this.drawingItems.length) return;
    let changed = false;
    let latestTrigger: TriggeredAlert | null = null;

    const updated = this.drawingItems.map((item) => {
      if (item.kind !== "alert" || item.triggered || !item.points[0]) return item;
      const target = item.points[0].price;
      const direction = item.direction ?? "above";

      let crossed = false;
      for (const candle of candidates) {
        if (direction === "above" && (candle.high >= target || candle.close >= target)) {
          crossed = true;
          break;
        }
        if (direction === "below" && (candle.low <= target || candle.close <= target)) {
          crossed = true;
          break;
        }
      }

      if (!crossed) return item;
      changed = true;
      latestTrigger = {
        id: item.id,
        price: target,
        priceLabel: this.activePriceFormatter(target),
        direction,
      };
      return { ...item, triggered: true };
    });

    if (!changed) return;
    this.drawingItems = updated;
    this.persistDrawings();
    this.syncDrawingsToPrimitive();
    if (latestTrigger) {
      this.view.set({ triggeredAlert: latestTrigger });
    }
  }

  private paneCoords(clientX: number, clientY: number): { x: number; y: number } | null {
    const rect = this.box.getBoundingClientRect();
    const x = clientX - rect.left;
    const y = clientY - rect.top;
    const pane = this.chart.paneSize(0);
    if (pane.width <= 0 || pane.height <= 0) return null;
    if (x < 0 || x >= pane.width || y < 0 || y >= pane.height) return null;
    return { x, y };
  }

  private anchorFromCoords(x: number, y: number): AnchorPoint | null {
    if (!this.candles.length || !this.cut) return null;
    const logical = this.chart.timeScale().coordinateToLogical(x);
    if (logical === null || !Number.isFinite(logical)) return null;

    const rawPrice = this.bodies.coordinateToPrice(y);
    if (rawPrice === null || !Number.isFinite(rawPrice)) return null;

    const count = this.candles.length;
    const stepSec = lasts(this.cut.step);
    const nearestIdx = Math.round(logical);

    let time: number;
    if (nearestIdx >= 0 && nearestIdx < count) {
      time = this.candles[nearestIdx].time;
    } else if (logical < 0) {
      time = Math.max(0, Math.round(this.candles[0].time + logical * stepSec));
    } else {
      time = Math.round(this.candles[count - 1].time + (logical - (count - 1)) * stepSec);
    }

    let snappedPrice = Math.max(rawPrice as number, 1e-18);
    if (this.magnet && nearestIdx >= 0 && nearestIdx < count) {
      const source = this.chartStyle === "heikin" && this.haCandles[nearestIdx]
        ? this.haCandles[nearestIdx]
        : this.candles[nearestIdx];
      const ohlc = [source.open, source.high, source.low, source.close];
      let bestPrice = snappedPrice;
      let bestDist = Infinity;
      for (const candidate of ohlc) {
        const coord = this.bodies.priceToCoordinate(candidate);
        if (coord === null || !Number.isFinite(coord)) continue;
        const dist = Math.abs((coord as number) - y);
        if (dist < bestDist) {
          bestDist = dist;
          bestPrice = candidate;
        }
      }
      snappedPrice = Math.max(bestPrice, 1e-18);
    }

    return { time, price: snappedPrice };
  }

  private cancelDraftOrTool() {
    if (this.draft || this.tool !== "cursor") {
      this.draft = null;
      this.tool = "cursor";
      this.box.style.cursor = "";
      this.drawings.setDraft(null, this.shift);
      this.publishDrawingView();
      return;
    }
    if (this.selectedDrawingId) {
      this.selectedDrawingId = null;
      this.drawings.setSelected(null);
      this.publishDrawingView();
    }
  }

  private attachInteractions() {
    const { signal } = this.gone;

    this.box.addEventListener("wheel", () => (this.touched = true), { capture: true, passive: true, signal });

    this.box.addEventListener(
      "pointerdown",
      (event: PointerEvent) => {
        this.touched = true;
        this.pressed = true;

        // Right-click cancels active drawing draft or armed tool.
        if (event.button === 2) {
          if (this.draft || this.tool !== "cursor") {
            event.preventDefault();
            event.stopPropagation();
            this.cancelDraftOrTool();
          }
          return;
        }

        if (event.button !== 0) return;

        const coords = this.paneCoords(event.clientX, event.clientY);
        if (!coords) {
          this.clickOrigin = null;
          return;
        }

        if (this.tool === "cursor") {
          this.clickOrigin = coords;
          return;
        }

        // Drawing tool armed: capture pointer click so the chart does not pan underneath.
        event.preventDefault();
        event.stopPropagation();
        this.clickOrigin = null;

        const anchor = this.anchorFromCoords(coords.x, coords.y);
        if (!anchor) return;

        if (this.tool === "hline" || this.tool === "alert") {
          const lastClose = this.candles.at(-1)?.close ?? anchor.price;
          const next: DrawingObject =
            this.tool === "alert"
              ? {
                  id: createDrawingId(),
                  kind: "alert",
                  points: [anchor],
                  direction: anchor.price >= lastClose ? "above" : "below",
                  triggered: false,
                }
              : {
                  id: createDrawingId(),
                  kind: "hline",
                  points: [anchor],
                };
          this.commitDrawing(next);
          return;
        }

        // Two-point tools: trend, fib, measure, box.
        if (!this.draft) {
          this.draft = {
            id: createDrawingId(),
            kind: this.tool,
            points: [anchor, { ...anchor }],
          };
          this.drawings.setDraft(this.draft, this.shift);
          return;
        }

        const finalized: DrawingObject = {
          ...this.draft,
          points: [this.draft.points[0], anchor],
        };
        this.commitDrawing(finalized);
      },
      { capture: true, signal },
    );

    this.box.addEventListener(
      "pointermove",
      (event: PointerEvent) => {
        if (!this.draft) return;
        const coords = this.paneCoords(event.clientX, event.clientY);
        if (!coords) return;
        const anchor = this.anchorFromCoords(coords.x, coords.y);
        if (!anchor) return;
        this.draft = {
          ...this.draft,
          points: [this.draft.points[0], anchor],
        };
        this.drawings.setDraft(this.draft, this.shift);
      },
      { passive: true, signal },
    );

    this.box.addEventListener(
      "pointerleave",
      () => {
        this.updateHoveredMark(null, null);
      },
      { passive: true, signal },
    );

    this.box.addEventListener(
      "contextmenu",
      (event: MouseEvent) => {
        if (this.draft || this.tool !== "cursor") {
          event.preventDefault();
          this.cancelDraftOrTool();
        }
      },
      { signal },
    );

    addEventListener(
      "pointerup",
      (event: PointerEvent) => {
        this.pressed = false;

        // Detect manual price-scale dragging so Foot's `auto` indicator stays accurate.
        const currentAuto = this.chart.priceScale("right").options().autoScale;
        if (currentAuto !== this.autoScaleOn) {
          this.autoScaleOn = currentAuto;
          this.view.set({ autoScale: currentAuto });
        }

        if (this.tool !== "cursor" || !this.clickOrigin) {
          this.clickOrigin = null;
          return;
        }

        const origin = this.clickOrigin;
        this.clickOrigin = null;
        const coords = this.paneCoords(event.clientX, event.clientY);
        if (!coords) return;
        if (Math.hypot(coords.x - origin.x, coords.y - origin.y) > 5) return;

        const hitId = this.drawings.hitTestDrawing(coords.x, coords.y);
        if (hitId !== this.selectedDrawingId) {
          this.selectedDrawingId = hitId;
          this.drawings.setSelected(hitId);
          this.publishDrawingView();
        }
      },
      { capture: true, signal },
    );

    addEventListener(
      "pointercancel",
      () => {
        this.pressed = false;
        this.clickOrigin = null;
      },
      { capture: true, signal },
    );

    addEventListener(
      "keydown",
      (event: KeyboardEvent) => {
        if (isEditableTarget(event.target)) return;

        if (event.key === "Escape") {
          if (this.draft || this.tool !== "cursor" || this.selectedDrawingId) {
            event.preventDefault();
            this.cancelDraftOrTool();
          }
          return;
        }

        if (event.key === "Delete" || event.key === "Backspace") {
          if (this.selectedDrawingId) {
            event.preventDefault();
            this.deleteSelectedDrawing();
          }
          return;
        }

        if (event.ctrlKey || event.metaKey) {
          const key = event.key.toLowerCase();
          if (key === "z" && !event.shiftKey) {
            if (this.undoStack.length > 0) {
              event.preventDefault();
              this.undoDrawing();
            }
          } else if ((key === "z" && event.shiftKey) || key === "y") {
            if (this.redoStack.length > 0) {
              event.preventDefault();
              this.redoDrawing();
            }
          }
        }
      },
      { signal },
    );
  }
}
