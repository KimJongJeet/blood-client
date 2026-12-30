import { type Candle, type Cut, FIRST, fromOurs, lasts, mergeCandleSeries, type Now, untilNow } from "@/lib/candles";
import { hear } from "@/lib/market";
import type { Drawing, Track } from "./draw";

/** Milliseconds between two questions for the newest candles from Blood SVM. */
const EVERY = 2_500;
/** So long they can wait for others that go along. */
const PATIENCE = 1_500;
/** Candles in a page of older ones, and the most that are caught up on after a pause. */
const PAGE = 500;
const MOST = 1_000;

/** `wait` as long as nothing is known, `none` for a coin that nobody has traded, `lost` when nobody answers. */
export type State = "wait" | "there" | "none" | "lost";

/** Per-track Blood-only state stored outside `Track` so `draw.ts` stays untouched and tracks GC cleanly. */
type BloodMeta = {
  /** True whenever Blood SVM owns live 2.5s candle ticks (both `whole` and partial tracked coins). */
  bloodLive: boolean;
  /** True once `dig()` has exhausted Blood SVM's older history. */
  bloodExhausted: boolean;
};

const bloodState = new WeakMap<Track, BloodMeta>();

const keyOf = ({ step, what, unit }: Cut) => `${step} ${what} ${unit}`;

/** Shows a cut and keeps it up to date strictly from Blood SVM. `tracks` holds what was shown of the coin before, and `now` says what the
 *  coin costs on the rest of the page. `move` is for whoever knows that this has changed. */
export function follow(drawing: Drawing, tracks: Map<string, Track>, cut: Cut, now: () => Now | null, tell: (state: State) => void): { stop: () => void; move: () => void } {
  const end = new AbortController();
  const { signal } = end;
  let track = tracks.get(keyOf(cut));
  let timer: ReturnType<typeof setTimeout> | undefined;
  let [busy, digging, fails] = [false, false, 0];
  let showing = false;

  const isBloodLive = (known: Track) => Boolean(known.ours || bloodState.get(known)?.bloodLive);

  const begin = async () => {
    const asked = Date.now();
    const count = Math.min(Math.max(FIRST, drawing.holds(cut)), 5_000);
    let candles: Candle[] = [];
    let ours = false;
    let whole = true;
    let bloodLive = false;
    let bloodExhausted = true;

    const own = await fromOurs(cut, count, null, signal);
    if (signal.aborted) return;
    if (own?.latest) hear(cut.mint, own.latest);
    // A node that knows nothing of the coin any more does not take back what is on the chart.
    if (!own && track?.candles.length) return;

    if (own && own.whole && own.candles.length > 0) {
      candles = own.candles;
      ours = true;
      bloodLive = true;
      bloodExhausted = candles.length < Math.min(count, 1_000);
      whole = bloodExhausted;
    } else if (own && !own.whole && own.candles.length > 0) {
      // Tracked Blood SVM coin with partial history: Blood SVM still owns live refreshes and historical paging.
      candles = mergeCandleSeries([], own.candles);
      ours = false;
      bloodLive = true;
      bloodExhausted = candles.length < Math.min(count, 1_000);
      whole = bloodExhausted;
    }

    if (signal.aborted) return;
    candles = untilNow(candles, cut, now());
    track = { cut, candles, whole, asked, spare: false, ours };
    bloodState.set(track, { bloodLive, bloodExhausted });
    tracks.set(keyOf(cut), track);

    showing = true;
    try {
      drawing.show(track);
    } finally {
      showing = false;
    }
    tell(candles.length ? "there" : "none");
    if (!whole) void dig();
  };

  const refresh = async (known: Track) => {
    const asked = Date.now();
    const count = Math.ceil((asked - known.asked) / 1000 / lasts(cut.step)) + 6;
    if (!known.candles.length || count > MOST || !isBloodLive(known)) return begin();
    const own = await fromOurs(cut, count, null, signal, PATIENCE);
    if (signal.aborted) return;
    if (!own) return begin();
    if (own.latest) hear(cut.mint, own.latest);
    if (own.whole && !known.ours) known.ours = true;
    const fresh = untilNow(mergeCandleSeries(known.candles.slice(-count), own.candles), cut, now());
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

  /** Asks Blood SVM for older candles as long as the view is near the oldest one. */
  const dig = async () => {
    if (digging) return;
    digging = true;
    while (!signal.aborted && track && !track.whole && drawing.near) {
      const known = track;
      const before = known.candles[0]?.time;
      if (before === undefined) break;
      const meta = bloodState.get(known);
      if (!isBloodLive(known) || meta?.bloodExhausted) {
        known.whole = true;
        break;
      }
      try {
        const res = await fromOurs(cut, PAGE, before, signal);
        if (signal.aborted) break;
        if (known !== track) continue;
        const older = (res?.candles ?? []).filter(({ time }) => time < before);
        if (older.length > 0) {
          const mergedOlder = mergeCandleSeries(older, []);
          drawing.dig(known, mergedOlder);
          if (res?.whole) known.ours = true;
          if (older.length < PAGE) {
            if (meta) meta.bloodExhausted = true;
            known.whole = true;
          }
        } else {
          if (meta) meta.bloodExhausted = true;
          known.whole = true;
          break;
        }
      } catch {
        if (!signal.aborted) await new Promise((done) => setTimeout(done, 4_000));
        break;
      }
      await new Promise(requestAnimationFrame);
    }
    digging = false;
  };

  const back = () => void (document.hidden || round());
  document.addEventListener("visibilitychange", back);
  drawing.edge = () => {
    if (showing) return;
    void dig();
  };
  if (track) {
    showing = true;
    try {
      drawing.show(track);
    } finally {
      showing = false;
    }
    tell(track.candles.length ? "there" : "none");
  }
  void round();

  const stop = () => {
    end.abort();
    clearTimeout(timer);
    document.removeEventListener("visibilitychange", back);
    drawing.edge = () => {};
  };
  const move = () => {
    const last = track?.candles.slice(-1) ?? [];
    const fresh = untilNow(last, cut, now());
    if (track && fresh !== last && !signal.aborted) drawing.add(track, fresh);
  };
  return { stop, move };
}
