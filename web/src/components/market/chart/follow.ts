import { type Cut, fromGecko, fromJupiter, fromOurs, lasts, type Spare } from "@/lib/candles";
import type { Drawing, Track } from "./draw";

/** Milliseconds between two questions for the newest candles. GeckoTerminal allows far fewer. */
const EVERY = 2_500;
const EVERY_SPARE = 20_000;
/** Candles to begin with, in a page of older ones, and the most that are caught up on after a pause. */
const FIRST = 500;
const PAGE = 500;
const MOST = 1_000;

/** `wait` as long as nothing is known, `none` for a coin that nobody has traded, `lost` when nobody answers. */
export type State = "wait" | "there" | "none" | "lost";

const keyOf = ({ step, what, unit }: Cut) => `${step} ${what} ${unit}`;

/** Shows a cut and keeps it up to date until it is told to stop. `tracks` holds what was shown of the coin before. */
export function follow(drawing: Drawing, tracks: Map<string, Track>, cut: Cut, spare: () => Spare, tell: (state: State) => void): () => void {
  const end = new AbortController();
  const { signal } = end;
  let track = tracks.get(keyOf(cut));
  let timer: ReturnType<typeof setTimeout> | undefined;
  let [busy, digging, fails] = [false, false, 0];

  const begin = async () => {
    const asked = Date.now();
    // As many as are there already, so that somebody who has scrolled back finds the same candles in the other unit.
    const count = Math.min(Math.max(FIRST, drawing.holds(cut)), 5_000);
    let candles;
    let second = false;
    let ours = false;
    const own = await fromOurs(cut, count, null, signal).catch(() => null);
    if (signal.aborted) return;
    if (own && own.whole && own.candles.length) {
      candles = own.candles;
      ours = true;
    } else {
      try {
        candles = await fromJupiter(cut, count, null, signal);
      } catch {
        if (signal.aborted) return;
        candles = await fromGecko(cut, count, null, spare(), signal);
        second = true;
      }
    }
    if (signal.aborted) return;
    track = { cut, candles, whole: candles.length < Math.min(count, ours ? 1_000 : count), asked, spare: second, ours };
    tracks.set(keyOf(cut), track);
    drawing.show(track);
    tell(candles.length ? "there" : "none");
    void dig();
  };

  const refresh = async (known: Track) => {
    const asked = Date.now();
    const count = Math.ceil((asked - known.asked) / 1000 / lasts(cut.step)) + 6;
    if (known.spare || !known.candles.length || count > MOST) return begin();
    let fresh;
    if (known.ours) {
      const own = await fromOurs(cut, count, null, signal);
      if (!own) return begin();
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
      const before = known.candles[0].time;
      try {
        const older = known.ours
          ? ((await fromOurs(cut, PAGE, before, signal))?.candles ?? [])
          : known.spare
            ? await fromGecko(cut, PAGE, before, spare(), signal)
            : await fromJupiter(cut, PAGE, before, signal);
        if (signal.aborted) break;
        if (known !== track) continue;
        known.whole = older.length < PAGE;
        drawing.dig(known, older.filter(({ time }) => time < before));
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
  drawing.edge = () => void dig();
  if (track) {
    drawing.show(track);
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
