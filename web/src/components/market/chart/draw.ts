import type { AutoscaleInfo, CandlestickData, HistogramData, IChartApi, ISeriesApi, ISeriesMarkersPluginApi, SeriesMarker, Time, UTCTimestamp } from "lightweight-charts";
import { bounds, type Candle, type Cut, indexAt, lasts, type Own } from "@/lib/candles";
import { amount, dollars, price } from "@/lib/money";
import { createStore } from "@/lib/store";
import { Ticker } from "./ticker";

type Library = typeof import("lightweight-charts");

/** All that is known of a cut so far. `whole` means that there are no older candles, `asked` is when it was last brought up to
 *  date, `ours` that it comes from our Blood node, and `spare` that it is GeckoTerminal's. */
export type Track = { cut: Cut; candles: Candle[]; whole: boolean; asked: number; spare: boolean; ours?: boolean };
/** The candle under the pointer, or the last one, and what the creator traded in it, in dollars. */
export type Look = { cut: Cut; candle: Candle; bought: number; sold: number };

const [UP, DOWN] = ["#46c988", "#d3202b"];
const [UP_FAINT, DOWN_FAINT] = ["rgba(70, 201, 136, 0.34)", "rgba(211, 32, 43, 0.46)"];
/** Candles of empty room between the last one and the right edge. */
const AHEAD = 7;
/** With fewer candles than this to the left of the view, older ones are asked for. */
const NEAR = 80;

/** Where the first candle of a young coin stands, in pixels from the left: beside TradingView's logo. */
const START = 72;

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
  const text = (n / 1000 ** step).toFixed(places).replace(/^0\.(0{4,})(?=[1-9])/, (_, zeros: string) => `0.0${[...String(zeros.length)].map((d) => SMALL[+d]).join("")}`);
  return `${unit === "usd" ? "$" : ""}${text}${UNITS[step]}`;
}

/** Open, high, low and close. A large market cap hardly moves in a short candle: then it gets the digits that do. */
export function ends({ open, high, low, close }: Candle, cut: Cut): string[] {
  const values = [open, high, low, close];
  const usual = values.map(writer(cut));
  if (new Set(usual).size > 1 || high === low) return usual;
  return values.map((n) => finely(n, cut, Math.max((high - low) / 2, high * 1e-6)));
}

/** The chart itself, outside of React. `remove` takes everything with it. */
export class Drawing {
  /** What the page around it shows: the candle that is looked at, and whether the newest ones are out of sight. */
  readonly view = createStore<{ look: Look | null; away: boolean }>({ look: null, away: false });
  /** Called when somebody comes near the oldest candle that is here. */
  edge: () => void = () => {};
  cut: Cut | null = null;

  private readonly chart: IChartApi;
  private readonly bodies: ISeriesApi<"Candlestick">;
  private readonly volumes: ISeriesApi<"Histogram">;
  private readonly arrows: ISeriesMarkersPluginApi<Time>;
  private readonly ticker: Ticker;
  private readonly gone = new AbortController();
  private candles: Candle[] = [];
  private own: Own[] = [];
  private traded = new Map<number, { bought: number; sold: number }>();
  private pointed: number | null = null;
  /** How far two marks of the axis are apart, where the usual digits do not show it. */
  private gap: number | null = null;
  private wild = 5;
  /** Seconds added to every time, so that days begin at midnight here and not in Greenwich. */
  private shift = 0;
  private touched = false;
  private pressed = false;

  constructor(library: Library, private readonly box: HTMLElement) {
    const { createChart, createSeriesMarkers, CandlestickSeries, HistogramSeries, ColorType, CrosshairMode, LineStyle } = library;
    const hair = { color: "rgba(255, 255, 255, 0.055)" };
    const cross = { color: "rgba(255, 255, 255, 0.34)", width: 1, style: LineStyle.Dashed, labelBackgroundColor: "#2b2b2e" } as const;
    this.chart = createChart(box, {
      autoSize: true,
      layout: { background: { type: ColorType.Solid, color: "#0d0d0e" }, textColor: "rgba(255, 255, 255, 0.62)", fontSize: 12, fontFamily: getComputedStyle(box).fontFamily, attributionLogo: true },
      grid: { vertLines: hair, horzLines: hair },
      crosshair: { mode: CrosshairMode.Normal, vertLine: cross, horzLine: cross },
      rightPriceScale: { borderColor: "rgba(255, 255, 255, 0.1)", scaleMargins: { top: 0.13, bottom: 0.24 }, entireTextOnly: true },
      timeScale: { borderColor: "rgba(255, 255, 255, 0.1)", minBarSpacing: 0.8, maxBarSpacing: 60, allowBoldLabels: false },
      // A finger that moves up or down scrolls the page.
      handleScroll: { vertTouchDrag: false },
      localization: { locale: "en-US" },
    });
    this.volumes = this.chart.addSeries(HistogramSeries, { priceScaleId: "", lastValueVisible: false, priceLineVisible: false, priceFormat: { type: "volume" } });
    this.volumes.priceScale().applyOptions({ scaleMargins: { top: 0.83, bottom: 0 } });
    this.bodies = this.chart.addSeries(CandlestickSeries, {
      upColor: UP, downColor: DOWN, wickUpColor: UP, wickDownColor: DOWN, borderVisible: false,
      priceLineStyle: LineStyle.Dashed, priceLineWidth: 1,
      autoscaleInfoProvider: (usual: () => AutoscaleInfo | null) => this.room(usual()),
    });
    this.arrows = createSeriesMarkers(this.bodies, [], { autoScale: true, zOrder: "top" });
    this.ticker = new Ticker(getComputedStyle(box).getPropertyValue("--font-headline") || "sans-serif");
    this.chart.panes()[0].attachPrimitive(this.ticker);

    this.chart.subscribeCrosshairMove(({ logical, point }) => {
      const at = point && logical !== undefined && this.candles[logical] ? logical : null;
      if (at === this.pointed) return;
      this.pointed = at;
      this.look();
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
    const { signal } = this.gone;
    for (const kind of ["wheel", "pointerdown"] as const) box.addEventListener(kind, () => (this.touched = true), { capture: true, passive: true, signal });
    box.addEventListener("pointerdown", () => (this.pressed = true), { capture: true, signal });
    for (const kind of ["pointerup", "pointercancel"] as const) addEventListener(kind, () => (this.pressed = false), { capture: true, signal });
  }

  remove() {
    this.gone.abort();
    this.edge = () => {};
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
    const digits = Math.min(Math.max(Math.ceil(-Math.log10(last)) + 5, 2), 20);
    const write = writer(cut);
    const formatter = (n: number) => (this.gap && n > 0 ? finely(n, cut, this.gap / 10) : write(Math.max(n, 0)));
    this.bodies.applyOptions({ priceFormat: { type: "custom", minMove: 10 ** -digits, base: 10 ** digits, formatter, tickmarksFormatter: (values: number[]) => this.marks(values, cut) } });
    this.chart.timeScale().applyOptions({ timeVisible: cut.step !== "1d", secondsVisible: lasts(cut.step) < 60 });
    if (!stays) {
      this.volumes.setData([]);
      this.chart.priceScale("right").setAutoScale(true);
    }
    this.fill();
    if (!stays) this.home();
    this.mark();
    this.look();
  }

  /** Nothing to show. */
  clear() {
    this.cut = null;
    this.candles = [];
    this.pointed = null;
    this.fill();
    this.mark();
    this.look();
  }

  /** Takes the newest candles in, one by one, so that the view does not move. */
  add({ candles }: Track, fresh: Candle[]) {
    const scale = this.chart.timeScale();
    let hole = false;
    for (const candle of fresh) {
      const last = candles.at(-1);
      if (!last || candle.time > last.time) {
        candles.push(candle);
        // The view goes along once the last candle is as near to the right edge as it is meant to be, and not before.
        const goes = scale.scrollPosition() <= AHEAD && !this.pressed;
        if (goes !== scale.options().shiftVisibleRangeOnNewBar) scale.applyOptions({ shiftVisibleRangeOnNewBar: goes });
        this.bodies.update(this.body(candle));
        this.volumes.update(this.volume(candle));
        continue;
      }
      const at = indexAt(candles, candle.time);
      const had = candles[at];
      if (had?.time !== candle.time) {
        candles.splice(at + 1, 0, candle);
        hole = true;
      } else if (had.close !== candle.close || had.volume !== candle.volume || had.high !== candle.high || had.low !== candle.low || had.open !== candle.open) {
        candles[at] = candle;
        const late = at < candles.length - 1;
        if (!hole) {
          this.bodies.update(this.body(candle), late);
          this.volumes.update(this.volume(candle), late);
        }
      }
    }
    if (hole) this.fill();
    this.mark();
    this.look();
  }

  /** Takes older candles in at the front. The library counts the view from the right, so it stays where it is. */
  dig({ candles }: Track, older: Candle[]) {
    if (!older.length) return;
    candles.unshift(...older);
    if (this.pointed !== null) this.pointed += older.length;
    this.fill();
    this.mark();
  }

  /** Keeps the candles clear of the numbers above them, which take two lines on a phone. */
  private fit() {
    const [wide, tall] = [this.box.clientWidth, this.box.clientHeight];
    if (!wide || !tall) return;
    const top = Math.min((wide < 620 ? 58 : 44) / tall, 0.3);
    this.chart.priceScale("right").applyOptions({ scaleMargins: { top, bottom: 0.24 }, minimumWidth: wide < 620 ? 58 : 74 });
  }

  /** Back to the newest candle. A coin with few of them begins at the left edge and has room to grow. */
  home() {
    this.fit();
    if (!this.candles.length || !this.box.clientWidth) return;
    this.touched = false;
    const wide = this.box.clientWidth - this.chart.priceScale("right").width();
    const count = this.candles.length;
    const space = Math.min(Math.max((wide * 0.5) / count, wide < 500 ? 6.5 : 8), 16);
    const room = wide / space;
    const start = START / space;
    const to = count + AHEAD + start > room ? count - 1 + AHEAD : room - start;
    this.chart.priceScale("right").setAutoScale(true);
    this.chart.timeScale().setVisibleLogicalRange({ from: to - room, to });
  }

  logarithmic(on: boolean) {
    this.wild = on ? 100 : 5;
    this.chart.priceScale("right").applyOptions({ mode: on ? 1 : 0, autoScale: true });
  }

  /** The coin's ticker, large and quiet behind the candles. */
  name(ticker: string) {
    this.ticker.write(ticker);
  }

  /** What the creator bought and sold, all that is known of it. */
  made(own: Own[]) {
    this.own = own;
    this.mark();
    this.look();
  }

  private body = ({ time, open, high, low, close }: Candle): CandlestickData => ({ time: (time + this.shift) as UTCTimestamp, open, high, low, close });
  private volume = ({ time, open, close, volume }: Candle): HistogramData => ({ time: (time + this.shift) as UTCTimestamp, value: volume, color: close >= open ? UP_FAINT : DOWN_FAINT });

  private fill() {
    this.bodies.setData(this.candles.map(this.body));
    this.volumes.setData(this.candles.map(this.volume));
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

  /** What the axis has to hold. The library knows how much room the arrows need besides. */
  private room(usual: AutoscaleInfo | null): AutoscaleInfo | null {
    const range = this.chart.timeScale().getVisibleLogicalRange();
    const found = range && bounds(this.candles, range.from, range.to, this.wild);
    return found ? { ...usual, priceRange: { minValue: found.low, maxValue: found.high } } : usual;
  }

  /** One arrow to a candle for all that the creator bought in it, and one for all that was sold. */
  private mark() {
    this.traded.clear();
    for (const { at, buy, usd } of this.own) {
      const index = indexAt(this.candles, at / 1000);
      if (index < 0) continue;
      const sum = this.traded.get(index) ?? { bought: 0, sold: 0 };
      sum[buy ? "bought" : "sold"] += usd;
      this.traded.set(index, sum);
    }
    const list: SeriesMarker<Time>[] = [];
    for (const [index, { bought, sold }] of [...this.traded].sort(([a], [b]) => a - b)) {
      const time = (this.candles[index].time + this.shift) as UTCTimestamp;
      if (bought) list.push({ time, position: "belowBar", shape: "arrowUp", color: UP, size: 1 });
      if (sold) list.push({ time, position: "aboveBar", shape: "arrowDown", color: "#f0454f", size: 1 });
    }
    this.arrows.setMarkers(list);
  }

  private look() {
    const at = this.pointed ?? this.candles.length - 1;
    const candle = this.candles[at];
    this.view.set({ look: candle && this.cut ? { cut: this.cut, candle, ...(this.traded.get(at) ?? { bought: 0, sold: 0 }) } : null });
  }
}
