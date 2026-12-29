import { type Candle, type Cut, fromGecko, fromJupiter, fromOurs, lasts, mergeCandleSeries, type Spare } from "@/lib/candles";
import type { Drawing, Track } from "./draw";

/** Milliseconds between two questions for the newest candles. GeckoTerminal allows far fewer. */
const EVERY = 2_500;
const EVERY_SPARE = 20_000;
/** Candles to begin with, in a page of older ones, and the most that are caught up on after a pause. */
const FIRST = 500;
const PAGE = 500;
const MOST = 1_000;
/** Minimum Blood SVM candles needed to cover the initial chart screen without any eager external backfill. */
const BLOOD_IMMEDIATE_MIN = 60;
/** Brief settle window after initial chart mount so layout resize ticks do not eagerly trigger external backfill. */
const BACKFILL_SETTLE_MS = 500;

/** `wait` as long as nothing is known, `none` for a coin that nobody has traded, `lost` when nobody answers. */
export type State = "wait" | "there" | "none" | "lost";

/** Per-track Blood-first state stored outside `Track` so `draw.ts` stays untouched and tracks GC cleanly. */
type BloodMeta = {
  /** True whenever Blood SVM owns live 2.5s candle ticks (both `whole` and pre-boot adopted coins). */
  bloodLive: boolean;
  /** True once `dig()` (or initial short-window backfill) has exhausted Blood SVM's older history. */
  bloodExhausted: boolean;
  /** True if pre-Blood historical backfill had to fall back from Jupiter to GeckoTerminal. */
  backfillSpare: boolean;
};

const bloodState = new WeakMap<Track, BloodMeta>();

const keyOf = ({ step, what, unit }: Cut) => `${step} ${what} ${unit}`;

async function fetchExternalPage(
  cut: Cut,
  count: number,
  before: number | null,
  spare: () => Spare,
  preferGecko: boolean,
  signal: AbortSignal,
): Promise<{ candles: Candle[]; spare: boolean }> {
  if (preferGecko) {
    return { candles: await fromGecko(cut, count, before, spare(), signal), spare: true };
  }
  try {
    return { candles: await fromJupiter(cut, count, before, signal), spare: false };
  } catch {
    if (signal.aborted) throw new DOMException("Aborted", "AbortError");
    return { candles: await fromGecko(cut, count, before, spare(), signal), spare: true };
  }
}

/** Shows a cut and keeps it up to date until it is told to stop. `tracks` holds what was shown of the coin before. */
export function follow(drawing: Drawing, tracks: Map<string, Track>, cut: Cut, spare: () => Spare, tell: (state: State) => void): () => void {
  const end = new AbortController();
  const { signal } = end;
  let track = tracks.get(keyOf(cut));
  let timer: ReturnType<typeof setTimeout> | undefined;
  let [busy, digging, fails] = [false, false, 0];
  let showing = false;
  let deferBackfillUntil = 0;

  const isBloodLive = (known: Track) => Boolean(known.ours || bloodState.get(known)?.bloodLive);

  const begin = async () => {
    const asked = Date.now();
    // As many as are there already, so that somebody who has scrolled back finds the same candles in the other unit.
    const count = Math.min(Math.max(FIRST, drawing.holds(cut)), 5_000);
    let candles: Candle[];
    let second = false;
    let ours = false;
    let whole = false;
    let bloodLive = false;
    let bloodExhausted = false;
    let backfillSpare = false;
    let deferLazyBackfill = false;

    const own = await fromOurs(cut, count, null, signal).catch(() => null);
    if (signal.aborted) return;

    if (own && own.whole && own.candles.length > 0) {
      // 100% Blood SVM coin: zero Jupiter calls on load, live refresh, or historical dig.
      candles = own.candles;
      ours = true;
      bloodLive = true;
      whole = candles.length < Math.min(count, 1_000);
    } else if (own && !own.whole && own.candles.length > 0) {
      // Pre-boot tracked coin: Blood SVM always owns the live edge (zero 2.5s Jupiter polling).
      bloodLive = true;
      const immediateMin = Math.min(count, BLOOD_IMMEDIATE_MIN);
      if (own.candles.length >= immediateMin) {
        // Enough Blood candles to cover the visible screen: render immediately with zero Jupiter calls.
        // Historical backfill fires lazily in `dig()` only if the user scrolls left past Blood's oldest candle.
        candles = own.candles;
        whole = false;
        bloodExhausted = false;
        deferLazyBackfill = true;
      } else {
        // Very short Blood window on an older coin: optionally backfill once before Blood's oldest candle.
        const beforeBlood = own.candles[0].time;
        const need = Math.max(count - own.candles.length, 1);
        const backfill = await fetchExternalPage(cut, need, beforeBlood, spare, false, signal).catch(() => null);
        if (signal.aborted) return;
        if (backfill) {
          backfillSpare = backfill.spare;
          const olderOnly = backfill.candles.filter(({ time }) => time < beforeBlood);
          candles = mergeCandleSeries(olderOnly, own.candles);
          bloodExhausted = true;
          whole = backfill.candles.length < need;
        } else {
          candles = own.candles;
          bloodExhausted = false;
          whole = false;
        }
      }
    } else {
      // Coin not yet indexed with candles in Blood SVM: fall back to Jupiter, then GeckoTerminal.
      const ext = await fetchExternalPage(cut, count, null, spare, false, signal);
      if (signal.aborted) return;
      candles = ext.candles;
      second = ext.spare;
      whole = candles.length < count;
    }

    if (signal.aborted) return;
    track = { cut, candles, whole, asked, spare: second, ours };
    bloodState.set(track, { bloodLive, bloodExhausted, backfillSpare });
    tracks.set(keyOf(cut), track);

    deferBackfillUntil = deferLazyBackfill ? Date.now() + BACKFILL_SETTLE_MS : 0;
    showing = true;
    try {
      drawing.show(track);
    } finally {
      showing = false;
    }
    tell(candles.length ? "there" : "none");
    if (!deferLazyBackfill) void dig();
  };

  const refresh = async (known: Track) => {
    const asked = Date.now();
    const count = Math.ceil((asked - known.asked) / 1000 / lasts(cut.step)) + 6;
    if (known.spare || !known.candles.length || count > MOST) return begin();
    let fresh: Candle[];
    if (isBloodLive(known)) {
      // Blood SVM owns the live edge for both `whole` and pre-boot tracked coins (zero 2.5s Jupiter polling).
      const own = await fromOurs(cut, count, null, signal);
      if (signal.aborted) return;
      if (!own) return begin();
      if (own.whole && !known.ours) known.ours = true;
      fresh = own.candles;
    } else {
      fresh = await fromJupiter(cut, count, null, signal);
    }
    if (signal.aborted) return;
    known.asked = asked;
    drawing.add(known, fresh);
  };

  const round = async () => {
    clearTimeout(timer);
    if (busy) return;
    busy = true;
    const begun = Date.now();
    let wait = EVERY;
    if (!document.hidden) {
      try {
        await (track && fails < 4 ? refresh(track) : begin());
        fails = 0;
        if (track?.spare) wait = EVERY_SPARE;
      } catch {
        fails++;
        wait = Math.min(EVERY * 2 ** fails, 30_000);
        if (!track && !signal.aborted) {
          drawing.clear();
          tell("lost");
        }
      }
    }
    busy = false;
    if (!signal.aborted) timer = setTimeout(round, Math.max(wait - (Date.now() - begun), 600));
  };

  /** Asks for older candles as long as the view is near the oldest one. */
  const dig = async () => {
    if (digging) return;
    digging = true;
    while (!signal.aborted && track && !track.whole && drawing.near) {
      const known = track;
      const before = known.candles[0]?.time;
      if (before === undefined) break;
      const meta = bloodState.get(known);
      const bloodLive = isBloodLive(known);
      try {
        let older: Candle[];
        if (known.ours) {
          const res = await fromOurs(cut, PAGE, before, signal);
          if (signal.aborted) break;
          if (known !== track) continue;
          older = res?.candles ?? [];
          known.whole = older.length < PAGE;
        } else if (bloodLive && meta && !meta.bloodExhausted) {
          // Dig Blood SVM history first until exhausted, and only then fall back externally.
          const res = await fromOurs(cut, PAGE, before, signal);
          if (signal.aborted) break;
          if (known !== track) continue;
          const bloodOlder = (res?.candles ?? []).filter(({ time }) => time < before);
          if (bloodOlder.length > 0) {
            older = bloodOlder;
            if (res?.whole) {
              known.ours = true;
              known.whole = bloodOlder.length < PAGE;
            }
          } else {
            meta.bloodExhausted = true;
            if (res?.whole) {
              known.ours = true;
              known.whole = true;
              break;
            }
            const ext = await fetchExternalPage(cut, PAGE, before, spare, meta.backfillSpare, signal);
            if (signal.aborted) break;
            if (known !== track) continue;
            meta.backfillSpare = ext.spare;
            older = ext.candles;
            known.whole = older.length < PAGE;
          }
        } else if (bloodLive && meta?.bloodExhausted) {
          const ext = await fetchExternalPage(cut, PAGE, before, spare, meta.backfillSpare, signal);
          if (signal.aborted) break;
          if (known !== track) continue;
          meta.backfillSpare = ext.spare;
          older = ext.candles;
          known.whole = older.length < PAGE;
        } else {
          older = known.spare
            ? await fromGecko(cut, PAGE, before, spare(), signal)
            : await fromJupiter(cut, PAGE, before, signal);
          if (signal.aborted) break;
          if (known !== track) continue;
          known.whole = older.length < PAGE;
        }

        const strictlyOlder = older.filter(({ time }) => time < before);
        if (strictlyOlder.length > 0) {
          drawing.dig(known, strictlyOlder);
        } else {
          known.whole = true;
          break;
        }
      } catch {
        // Every move of the mouse asks again. Not at once after a refusal.
        if (!signal.aborted) await new Promise((done) => setTimeout(done, 4_000));
        break;
      }
      // The chart moves its view with the next picture it draws.
      await new Promise(requestAnimationFrame);
    }
    digging = false;
  };

  const back = () => void (document.hidden || round());
  document.addEventListener("visibilitychange", back);
  drawing.edge = () => {
    if (showing) return;
    if (deferBackfillUntil > 0 && Date.now() < deferBackfillUntil && !drawing.view.get().away) return;
    void dig();
  };
  if (track) {
    const cachedMeta = bloodState.get(track);
    if (cachedMeta?.bloodLive && !track.ours && !cachedMeta.bloodExhausted) {
      deferBackfillUntil = Date.now() + BACKFILL_SETTLE_MS;
    }
    showing = true;
    try {
      drawing.show(track);
    } finally {
      showing = false;
    }
    tell(track.candles.length ? "there" : "none");
  }
  void round();

  return () => {
    end.abort();
    clearTimeout(timer);
    document.removeEventListener("visibilitychange", back);
    drawing.edge = () => {};
  };
}
