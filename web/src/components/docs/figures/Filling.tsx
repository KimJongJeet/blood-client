"use client";

import { Play } from "@phosphor-icons/react";
import { useReducedMotion } from "motion/react";
import { useEffect, useRef, useState } from "react";
import { ms, PLAN_NS, SET_SIZE, SLOT_US, WINDOW } from "@/lib/docs/facts";
import { useWidth } from "@/lib/docs/use-width";
import { inSight } from "@/lib/in-sight";
import { Press } from "../Controls";

const SETS = 13;
const ALL = SETS * SET_SIZE;
/** Milliseconds between two looks of the node at what is missing. */
const LOOK = ms(PLAN_NS);
/** So many times slower than the real thing. */
const SLOWER = 6;

/** For every shred: when its answer lands, when that is overdue, and how often it was asked for. `road` counts the
 *  questions that are not overdue. */
type Run = { lands: number[]; due: number[]; tries: number[]; have: boolean[]; ms: number; left: number; road: number };

const begin = (): Run => ({ lands: Array(ALL).fill(0), due: Array(ALL).fill(0), tries: Array(ALL).fill(0), have: Array(ALL).fill(false), ms: 0, left: ALL, road: 0 });

/** One look of the node, by its own rules. The leader sends the block out set by set for as long as a slot takes. An
 *  answer needs 20 to 110 ms, and one in twenty gets lost. */
function advance(run: Run) {
  run.ms += LOOK;
  run.road = 0;
  for (let i = 0; i < ALL; i++) {
    if (run.have[i] || !run.tries[i]) continue;
    if (run.lands[i] <= run.ms) {
      run.have[i] = true;
      run.left--;
    } else if (run.due[i] > run.ms) run.road++;
  }
  const out = Math.min(SETS, Math.ceil((run.ms * 1000 * SETS) / SLOT_US)) * SET_SIZE;
  for (let i = 0; i < out && run.road < WINDOW; i++) {
    if (run.have[i] || run.due[i] > run.ms) continue;
    // The second time two helpers are asked, so both answers would have to get lost.
    const lost = Math.random() < (run.tries[i] ? 1 / 400 : 1 / 20);
    run.lands[i] = lost ? Infinity : run.ms + 20 + Math.random() * 90;
    run.due[i] = run.ms + 120;
    run.tries[i]++;
    run.road++;
  }
}

/** How a block comes in while its leader is still making it: a row for every set, the first one on top. */
export function Filling() {
  const calm = useReducedMotion();
  const canvas = useRef<HTMLCanvasElement>(null);
  const [box, width] = useWidth<HTMLDivElement>();
  const run = useRef(begin());
  const [state, setState] = useState({ ms: 0, left: ALL, road: 0 });
  const [playing, setPlaying] = useState(false);

  const paint = () => {
    const context = canvas.current?.getContext("2d");
    if (!canvas.current || !context || !width) return;
    const scale = Math.min(devicePixelRatio || 1, 2);
    const [step, row] = [width / SET_SIZE, width > 500 ? 22 : 15];
    canvas.current.width = Math.round(width * scale);
    canvas.current.height = Math.round(row * SETS * scale);
    context.scale(scale, scale);
    const { have, tries } = run.current;
    for (let i = 0; i < ALL; i++) {
      context.fillStyle = have[i] ? "#d3202b" : tries[i] > 1 ? "#f5f5f5" : tries[i] ? "#ffc9a8" : "#1b1b1e";
      context.beginPath();
      context.roundRect((i % SET_SIZE) * step + 1, Math.floor(i / SET_SIZE) * row + 1.5, step - 2, row - 3, 3);
      context.fill();
    }
  };
  useEffect(paint);

  const show = () => setState({ ms: run.current.ms, left: run.current.left, road: run.current.road });
  useEffect(() => {
    if (!playing) return;
    const timer = setInterval(() => {
      advance(run.current);
      show();
      if (run.current.left === 0) setPlaying(false);
    }, LOOK * SLOWER);
    return () => clearInterval(timer);
  }, [playing]);

  const play = () => {
    run.current = begin();
    if (calm) while (run.current.left > 0) advance(run.current);
    else setPlaying(true);
    show();
  };
  /** It starts by itself once, when it comes into view. */
  useEffect(() => {
    if (!box.current) return;
    const sight = new IntersectionObserver((seen) => {
      if (!inSight(seen)) return;
      sight.disconnect();
      play();
    }, { threshold: 0.6 });
    sight.observe(box.current);
    return () => sight.disconnect();
  }, [calm]);

  return (
    <figure aria-label="The 416 shreds of a block come in while the block is being made" className="card overflow-hidden">
      <div className="p-4 sm:p-6">
        <div className="mb-5 flex flex-wrap items-end justify-between gap-4">
          <p className="flex items-baseline gap-3">
            <span className="figures text-[38px]">{(state.ms / 1000).toFixed(2)} s</span>
            <span className="text-[17px] text-white/70">
              {state.left ? `${state.left} to go` : "all 416 are in"}
              {state.road > 0 && <span className="max-sm:hidden">, {state.road} questions on the road</span>}
            </span>
          </p>
          <Press icon={Play} onClick={play} disabled={playing}>Fill it again</Press>
        </div>
        <div ref={box} className="h-[195px] md:h-[286px]">
          <canvas ref={canvas} className="block h-full w-full" />
        </div>
        <ul className="mt-5 flex flex-wrap gap-x-6 gap-y-2 text-[16px] text-white/80">
          {[["#d3202b", "in"], ["#ffc9a8", "asked for"], ["#f5f5f5", "asked again"], ["#1b1b1e", "not made yet"]].map(([colour, name]) => (
            <li key={name} className="flex items-center gap-2.5">
              <span className="size-3.5 rounded-[4px] ring-1 ring-white/20" style={{ background: colour }} /> {name}
            </li>
          ))}
        </ul>
      </div>
      <figcaption className="border-t border-white/10 px-4 py-4 text-[16px] leading-relaxed text-white/65 sm:px-6">
        A row is a set of 32, the first set on top. It runs by the node&apos;s rules, six times slower than the real thing, with made-up delays.
      </figcaption>
    </figure>
  );
}
