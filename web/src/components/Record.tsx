"use client";

import { Scissors } from "@phosphor-icons/react";
import { motion } from "motion/react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useFeed } from "@/lib/feed";
import type { Live } from "@/lib/feed-types";
import { meaning } from "@/lib/record";
import { BEAT, EDGE, LEAD, PIECE, Scaffold, seats } from "@/lib/scaffold";
import { Button } from "./Button";
import { Panorama } from "./Panorama";

/** CSS pixels to one of the picture, where there is room for words beside the pieces, and how many of them the board has. */
const PIXEL = 4;
const BOARD = 132;

/** A record that just came in, cut into its parts, and every byte of it. */
export function Record() {
  const { live } = useFeed();
  const [held, setHeld] = useState<Live["sample"]>(null);
  const [field, setField] = useState("signature");
  const scene = useRef<Scaffold>(null);
  scene.current ??= new Scaffold();
  const sample = held ?? live?.sample ?? null;
  if (!held && sample) setHeld(sample);
  const fields = sample?.fields ?? [];
  const places = useMemo(() => seats(fields, BOARD), [sample]);
  scene.current.chosen = fields.findIndex(([name]) => name === field);

  useEffect(() => {
    if (sample) scene.current!.cut(sample.fields, performance.now() / 1000, matchMedia("(prefers-reduced-motion: reduce)").matches);
  }, [sample]);

  return (
    <>
      <div
        onPointerMove={({ currentTarget, clientX, clientY }) => {
          const { left, top, width } = currentTarget.getBoundingClientRect();
          const size = width / scene.current!.across;
          const found = scene.current!.at((clientX - left) / size, (clientY - top) / size);
          if (found >= 0) setField(fields[found][0]);
        }}
      >
        <Panorama
          title="Cut open"
          lead="A node's signed message, byte by byte."
          show={scene.current}
          high="lg:min-h-[740px]"
          over={
            <ul className="max-xl:hidden" key={fields[0]?.[1]}>
              {fields.map((entry, i) => (
                <motion.li
                  key={entry[0]}
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  transition={{ delay: LEAD + i * BEAT + 0.4, duration: 0.25 }}
                  onPointerEnter={() => setField(entry[0])}
                  className="absolute flex w-[150px] flex-col justify-center text-[16px] leading-[1.25]"
                  style={{ left: `calc(${places[i].column} * (50% - ${4 * PIXEL}px) + ${(EDGE.x + PIECE + 2) * PIXEL}px)`, top: (EDGE.y + 1 + places[i].top) * PIXEL, height: places[i].high * PIXEL }}
                >
                  <span className={`first-letter:uppercase ${entry[0] === field ? "text-accent" : "text-white/65"}`}>{entry[0]}</span>
                  <span className="font-semibold tabular-nums" suppressHydrationWarning>{meaning(entry, sample!.node)}</span>
                </motion.li>
              ))}
            </ul>
          }
        >
          <Button onClick={() => setHeld(live?.sample ?? held)} icon={Scissors}>Cut the next one</Button>
        </Panorama>
      </div>

      <section className="card mt-5 grid gap-px overflow-hidden bg-white/10 lg:max-xl:grid-cols-[1.45fr_1fr]">
        <ul className="bg-panel py-3 lg:order-last xl:hidden">
          {fields.map((entry) => (
            <li key={entry[0]}>
              <button
                type="button"
                onPointerEnter={() => setField(entry[0])}
                onFocus={() => setField(entry[0])}
                onClick={() => setField(entry[0])}
                className={`flex w-full items-baseline justify-between gap-6 px-5 py-3 text-left text-[17px] transition-colors sm:px-8 ${entry[0] === field ? "bg-white/[0.07]" : ""}`}
              >
                <span className={`first-letter:uppercase ${entry[0] === field ? "text-white" : "text-white/70"}`}>{entry[0]}</span>
                <span className="text-right text-white" suppressHydrationWarning>{meaning(entry, sample!.node)}</span>
              </button>
            </li>
          ))}
        </ul>
        <motion.div
          key={fields[0]?.[1]}
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          transition={{ duration: 0.4 }}
          className="grid min-h-[260px] grid-cols-[repeat(auto-fill,minmax(34px,1fr))] content-start bg-panel p-5 font-mono text-[17px] sm:p-9"
        >
          {fields.flatMap(([name, hex]) =>
            (hex.match(/../g) ?? []).map((pair, i) => (
              <span
                key={`${name}${i}`}
                onPointerEnter={() => setField(name)}
                className={`grid h-9 cursor-default place-items-center transition-colors duration-150 ${name === field ? "bg-blood text-white" : "text-white/55"}`}
              >
                {pair}
              </span>
            )),
          )}
        </motion.div>
      </section>
    </>
  );
}
