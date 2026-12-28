"use client";

import { Eraser, Plus } from "@phosphor-icons/react";
import { useEffect, useRef, useState } from "react";
import { BITS, WORDS } from "@/lib/docs/facts";
import { useWidth } from "@/lib/docs/use-width";
import { count } from "@/lib/format";
import { Press } from "../Controls";

const DOWN = 64;
/** Close to what the node puts in: up to two records of every node it knows, spread over 64 parts. */
const USUAL = 120;
const PRIME = 0x100000001b3n;
const MASK = 0xffff_ffff_ffff_ffffn;

/** The node's own hash: FNV-1a that starts from a key. */
function fnv(key: bigint, bytes: Uint8Array) {
  let h = key;
  for (const byte of bytes) h = ((h ^ BigInt(byte)) * PRIME) & MASK;
  return h;
}

/** A filter with all its bits, 116 words of 64. Records are random hashes, as real ones look. */
export function Bloom() {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [box, width] = useWidth<HTMLDivElement>();
  const keys = useRef<bigint[]>([]);
  const bits = useRef(new Uint8Array(BITS));
  const [held, setHeld] = useState(0);
  const [last, setLast] = useState<number[]>([]);
  const set = bits.current.reduce((sum, bit) => sum + bit, 0);
  const hidden = (set / BITS) ** 8;

  const add = (records: number) => {
    let spots: number[] = [];
    for (let i = 0; i < records; i++) {
      const hash = crypto.getRandomValues(new Uint8Array(32));
      spots = keys.current.map((key) => Number(fnv(key, hash) % BigInt(BITS)));
      for (const spot of spots) bits.current[spot] = 1;
    }
    setLast(spots);
    setHeld((before) => before + records);
  };
  const empty = () => {
    keys.current = [...crypto.getRandomValues(new BigUint64Array(8))];
    bits.current.fill(0);
    setLast([]);
    setHeld(0);
  };
  useEffect(() => {
    empty();
    add(USUAL);
  }, []);

  useEffect(() => {
    const context = canvas.current?.getContext("2d");
    if (!canvas.current || !context || !width) return;
    const pitch = width / WORDS;
    const scale = Math.min(devicePixelRatio || 1, 2);
    canvas.current.width = Math.round(width * scale);
    canvas.current.height = Math.round(pitch * DOWN * scale);
    context.scale(scale, scale);
    const dot = (spot: number, radius: number) => {
      context.beginPath();
      context.arc(((spot >> 6) + 0.5) * pitch, ((spot & 63) + 0.5) * pitch, radius * pitch, 0, 7);
      context.fill();
    };
    context.fillStyle = "rgb(255 255 255 / 0.13)";
    for (let spot = 0; spot < BITS; spot++) if (!bits.current[spot]) dot(spot, 0.2);
    context.fillStyle = "#e2323d";
    for (let spot = 0; spot < BITS; spot++) if (bits.current[spot]) dot(spot, 0.43);
    context.fillStyle = "#ffffff";
    for (const spot of last) dot(spot, 0.75);
  }, [width, held, last]);

  return (
    <figure aria-label="A Bloom filter of 7,424 bits. Every record that is added sets eight of them." className="card overflow-hidden">
      <div className="p-4 sm:p-6">
        <div ref={box} style={{ aspectRatio: `${WORDS} / ${DOWN}` }}>
          <canvas ref={canvas} className="block h-full w-full" />
        </div>
        <dl className="mt-6 grid gap-x-8 gap-y-4 sm:grid-cols-3">
          {[
            [count(held), "records in it"],
            [count(set), "of 7,424 bits set"],
            [set ? (hidden > 0.01 ? `${(hidden * 100).toFixed(1)}%` : `1 in ${count(Number((1 / hidden).toPrecision(2)))}`) : "none", "chance to hide a record we lack"],
          ].map(([value, name]) => (
            <div key={name} className="flex flex-col gap-1.5">
              <dt className="order-2 text-[16px] text-white/65">{name}</dt>
              <dd className="figures whitespace-nowrap text-[30px]">{value}</dd>
            </div>
          ))}
        </dl>
        <div className="mt-6 flex flex-wrap gap-2.5">
          <Press icon={Plus} onClick={() => add(1)}>One record</Press>
          <Press icon={Plus} onClick={() => add(100)}>A hundred</Press>
          <Press icon={Eraser} onClick={empty}>Empty, new keys</Press>
        </div>
      </div>
      <figcaption className="border-t border-white/10 px-4 py-4 text-[16px] leading-relaxed text-white/65 sm:px-6">
        A column is one 64-bit word. White are the eight bits of the record that came last. It opens with {USUAL} records.
      </figcaption>
    </figure>
  );
}
