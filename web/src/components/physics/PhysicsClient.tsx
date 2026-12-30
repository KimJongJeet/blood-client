"use client";

import { useEffect, useRef, useState } from "react";
import { Figures } from "@/components/Figures";
import { Leader } from "@/components/Leader";
import { Panorama } from "@/components/Panorama";
import { BlockLink, Facts, Proof } from "@/components/Proof";
import { ARRIVALS_URL, type Arrival, readArrivals } from "@/lib/arrivals";
import { atNode } from "@/lib/door";
import { useFeed } from "@/lib/feed";
import type { Past } from "@/lib/feed-types";
import { count, short } from "@/lib/format";
import { Rose, SLOWER } from "@/lib/rose";

const BLANK = "…";
/** Rows that are seen at a time, and how often the numbers follow the window, in milliseconds. */
const ROWS = 7;
const TICK_MS = 90;

const ms = (seconds: number) => `${(seconds * 1000).toFixed(1)} ms`;

/** What our node did with one real block, piece by piece: a window that fills with light, and the numbers it is made of. */
export function PhysicsClient() {
  const [rose] = useState(() => new Rose());
  const [block, setBlock] = useState<Arrival | null>(null);
  const [time, setTime] = useState(0);
  const [lost, setLost] = useState(false);
  const { past } = useFeed();
  const known = useRef(past);
  useEffect(() => {
    known.current = past;
  }, [past]);

  useEffect(() => {
    let gone = false;
    /** The newest whole block whose hash we know as well. Without an answer the one we have shines on, and we ask again. */
    const next = async () => {
      const answer = await fetch(atNode(ARRIVALS_URL), { cache: "no-store", signal: AbortSignal.timeout(3_000) }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
      if (gone) return;
      const whole = readArrivals(answer).filter(({ whole, first }) => whole !== null && first !== null);
      const found = whole.findLast(({ slot }) => known.current.some(([seen]) => seen === slot)) ?? whole.at(-1);
      setLost(!found);
      if (!found || found.slot === rose.block?.slot) return;
      rose.show(found);
      setBlock(found);
    };
    rose.onEnd = () => void next();
    void next();
    let asked = performance.now();
    const ticks = setInterval(() => {
      if (document.hidden) return;
      const now = performance.now();
      rose.go(now / 1000);
      setTime(rose.time);
      if (rose.block || now - asked < 2_000) return;
      asked = now;
      void next();
    }, TICK_MS);
    return () => {
      gone = true;
      clearInterval(ticks);
    };
  }, [rose]);

  const pull = (seconds: number) => {
    rose.pull(seconds);
    setTime(rose.time);
  };
  const grip = (held: boolean) => () => {
    rose.held = held;
  };

  // What was in at that moment, the last of it first.
  const first = block?.first ?? 0;
  const pieces = (block?.sets ?? []).filter(({ to }) => to - first <= time).sort((a, b) => b.to - a.to);
  const all = (what: "pieces" | "mended" | "transactions") => (block ? count(pieces.reduce((sum, piece) => sum + piece[what], 0)) : BLANK);

  return (
    <>
      <Panorama title="Inside a block" lead="Every pane is a piece of it, as it came in." show={rose}>
        <label className="block">
          <span className="flex items-baseline justify-between gap-4 text-[18px] font-semibold">
            Turn back time
            <span className="figures text-[26px] tabular-nums">{Math.round(time * 1000)} ms</span>
          </span>
          <input
            type="range"
            min={0}
            max={rose.long || 1}
            step={0.001}
            value={time}
            onChange={(event) => pull(Number(event.target.value))}
            onPointerDown={grip(true)}
            onPointerUp={grip(false)}
            onPointerCancel={grip(false)}
            onBlur={grip(false)}
            className="slide mt-2"
          />
        </label>
        <p className="mt-3 text-[18px] text-white/90">{lost ? "Our node cannot be read right now." : `${SLOWER} times slower than it was.`}</p>
      </Panorama>

      <Figures items={[[all("pieces"), "shreds came in"], [all("mended"), "shreds we mended"], [all("transactions"), "transactions"]]} />

      <div className="mt-5 grid grid-cols-[minmax(0,1fr)] gap-5 lg:grid-cols-[minmax(0,1.42fr)_minmax(0,1fr)]">
        <Proof
          title="Piece by piece"
          heads={[["Piece"], ["Began", "text-right"], ["Whole", "text-right"], ["Mended", "text-right max-sm:hidden"], ["Transactions", "text-right max-sm:hidden"]]}
          columns="grid-cols-[3.6rem_minmax(0,1fr)_minmax(0,1fr)] sm:grid-cols-[3.6rem_repeat(3,minmax(0,1fr))_7rem]"
          rows={ROWS}
          lines={pieces.slice(0, ROWS + 1).map(({ index, from, to, mended, transactions }) => ({ key: `${block!.slot}/${index}`, cells: [index + 1, ms(from - first), ms(to - first), `${mended} of 32`, count(transactions)] }))}
        />
        <Whole block={block} known={past.find(([slot]) => slot === block?.slot)} />
      </div>
    </>
  );
}

/** Which block it is, so that anybody can look it up elsewhere. */
function Whole({ block, known }: { block: Arrival | null; known?: Past }) {
  const after = (time: number | null | undefined) => (block && time ? ms(time - block.first!) : null);
  return (
    <Facts
      title="The whole block"
      items={[
        ["Block", block && <BlockLink slot={block.slot} />],
        ["Leader", block && <Leader name={block.leader} />],
        ["Hash", known && <span title={known[1]}>{short(known[1], 6)}</span>],
        ["Built on", known && <BlockLink slot={known[8]} />],
        ["Pieces", block && count(block.sets.length)],
        ["Came in", after(block?.whole)],
        ["Checked", after(block?.checked)],
        ["Handed on", after(block?.kept)],
      ]}
    />
  );
}
