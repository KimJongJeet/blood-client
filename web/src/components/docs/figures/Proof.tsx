"use client";

import { CheckCircle, Lightning, ArrowCounterClockwise, XCircle } from "@phosphor-icons/react";
import { useEffect, useMemo, useState } from "react";
import { fromBase58, fromBase64, hex, sha256 } from "@/lib/docs/bytes";
import { SET_SIZE, SHRED_SIZE, STEP, STEPS } from "@/lib/docs/facts";
import { Press, Vein } from "../Controls";

const SEAL = 64;
const PROOF = 1083;
/** The byte that the reader may bend, somewhere in the data. */
const BENT = 600;

type Step = { left: string; right: string; ours: "left" | "right"; both: string };
type Climb = { place: number; bent: boolean; leaf: string; steps: Step[]; root: string; signed: boolean | null };

const joined = (left: Uint8Array, right: Uint8Array) => sha256("\u0001SOLANA_MERKLE_SHREDS_NODE", left.subarray(0, STEP), right.subarray(0, STEP));

/** Whether the leader's key signed this root. `null` where the browser cannot tell. */
async function isSigned(leader: string, seal: Uint8Array<ArrayBuffer>, root: Uint8Array<ArrayBuffer>) {
  try {
    const key = await crypto.subtle.importKey("raw", fromBase58(leader), "Ed25519", false, ["verify"]);
    return await crypto.subtle.verify("Ed25519", key, seal, root);
  } catch {
    return null;
  }
}

/** The same steps as `read_shred` in node/shred.blood. */
async function climb(shred: Uint8Array<ArrayBuffer>, place: number, bent: boolean, leader: string): Promise<Climb> {
  if (bent) {
    shred = shred.slice();
    shred[BENT] ^= 1;
  }
  let root = await sha256("\u0000SOLANA_MERKLE_SHREDS_LEAF", shred.subarray(SEAL, PROOF));
  const leaf = hex(root);
  const steps: Step[] = [];
  for (let step = 0; step < STEPS; step++) {
    const other = shred.subarray(PROOF + step * STEP, PROOF + step * STEP + STEP);
    const ours = (place >> step) & 1 ? "right" : "left";
    const [left, right] = ours === "left" ? [root, other] : [other, root];
    root = await joined(left, right);
    steps.push({ left: hex(left).slice(0, 8), right: hex(right).slice(0, 8), ours, both: hex(root).slice(0, 8) });
  }
  return { place, bent, leaf, steps, root: hex(root), signed: await isSigned(leader, shred.slice(0, SEAL), root) };
}

/** Thirty-two real shreds, their tree, and the way up from the one the reader picks. The browser does the hashing. */
export function Proof({ root, leader, slot }: { root: string; leader: string; slot: string }) {
  const [set, setSet] = useState<{ first: number; bytes: Uint8Array<ArrayBuffer> } | null>(null);
  const [place, setPlace] = useState(21);
  const [bent, setBent] = useState(false);
  const [way, setWay] = useState<Climb | null>(null);

  useEffect(() => {
    let gone = false;
    void import("@/lib/docs/set.json").then((file) => !gone && setSet({ first: file.first, bytes: fromBase64(file.bytes) }));
    return () => {
      gone = true;
    };
  }, []);
  useEffect(() => {
    if (!set) return;
    let gone = false;
    void climb(set.bytes.slice(place * SHRED_SIZE, (place + 1) * SHRED_SIZE), place, bent, leader).then((found) => !gone && setWay(found));
    return () => {
      gone = true;
    };
  }, [set, place, bent, leader]);

  const good = way ? way.root === root : true;
  const index = (set?.first ?? 160) + place;
  return (
    <figure aria-label="A Merkle tree over 64 leaves. Pick one of the 32 data shreds and its way up to the root lights up." className="card overflow-hidden">
      <div className="p-4 sm:p-6">
        <Tree place={place} good={good} onPick={setPlace} size={[696, 330]} spots={[3.7, 4.6, 5.8, 7.5, 9.5, 12.5, 19]} className="max-md:hidden" />
        <Tree place={place} good={good} onPick={setPlace} size={[343, 300]} spots={[2, 2.9, 4, 5.6, 7.6, 10.5, 16]} className="md:hidden" />
        <div className="mt-2 grid items-center gap-x-6 gap-y-3 md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
          <Vein label="Shred" text={`Shred ${index}`} value={place} max={SET_SIZE - 1} onChange={setPlace} />
          <div className="flex items-center justify-between gap-4">
            <span className="figures text-[26px]">Shred {index}</span>
            <Press icon={bent ? ArrowCounterClockwise : Lightning} on={bent} onClick={() => setBent(!bent)}>{bent ? "Put it back" : "Flip one bit"}</Press>
          </div>
        </div>
      </div>

      <div className="border-t border-white/10 px-4 py-5 sm:px-6">
        <div className="grid grid-cols-[repeat(3,minmax(0,1fr))] gap-x-4 text-[15px] text-white/60 md:grid-cols-[70px_repeat(3,minmax(0,1fr))]">
          <span className="max-md:hidden">Step</span>
          <span>Left</span>
          <span>Right</span>
          <span>Hash of both</span>
        </div>
        <ol className="mt-1">
          {Array.from({ length: STEPS }, (_, i) => {
            const step = way?.steps[i];
            const look = (side: "left" | "right") => (step?.ours === side ? (good ? "text-[#ff5a55]" : "text-white/50") : "text-[#ffc9a8]");
            return (
              <li key={i} className="grid grid-cols-[repeat(3,minmax(0,1fr))] gap-x-4 border-b border-white/[0.07] py-2.5 font-mono text-[16px] last:border-0 md:grid-cols-[70px_repeat(3,minmax(0,1fr))] md:text-[17px]">
                <span className="font-sans text-white/70 max-md:hidden">{i + 1}</span>
                <span className={look("left")}>{step?.left ?? "…"}</span>
                <span className={look("right")}>{step?.right ?? "…"}</span>
                <span className="text-white">{step?.both ?? "…"}</span>
              </li>
            );
          })}
        </ol>
        <div aria-live="polite" className={`mt-4 flex items-start gap-3.5 rounded-[14px] border p-4 ${good ? "border-blood/60 bg-blood/12" : "border-dashed border-white/35 bg-white/[0.04]"}`}>
          {good ? <CheckCircle size={27} weight="fill" className="shrink-0 text-[#ff5a55]" /> : <XCircle size={27} weight="bold" className="shrink-0 text-white/75" />}
          <p className="min-w-0 text-[17px] leading-[1.5] text-white/80">
            <b className="font-semibold text-white">{good ? "It leads to the root of the set." : "It leads somewhere else, so the shred is refused."}</b>{" "}
            {way?.signed === true && "And the leader's signature on this shred holds for that root."}
            {way?.signed === false && "The leader's signature does not hold for this root either."}
            <span className="mt-1 block font-mono text-[15px] text-[#ffc9a8] [overflow-wrap:anywhere]">{way?.root ?? root}</span>
          </p>
        </div>
      </div>
      <figcaption className="border-t border-white/10 px-4 py-4 text-[16px] leading-relaxed text-white/65 sm:px-6">
        Set 5 of slot {slot}. Your browser hashes the real bytes as you move. Red is ours, peach comes from the proof, eight digits of each are shown.
      </figcaption>
    </figure>
  );
}

function Tree({ place, good, onPick, size: [w, h], spots, className }: { place: number; good: boolean; onPick: (place: number) => void; size: [number, number]; spots: number[]; className: string }) {
  const leaves = SET_SIZE * 2;
  const at = (level: number, i: number): [number, number] => {
    const span = leaves >> level;
    return [+(((i + 0.5) * w) / span).toFixed(2), +(h - 30 - (level * (h - 30 - spots[STEPS] - 8)) / STEPS).toFixed(2)];
  };
  /** Everything that does not change with the choice. */
  const rest = useMemo(() => {
    let lines = "";
    for (let level = 0; level < STEPS; level++) {
      for (let i = 0; i < leaves >> level; i++) {
        const [[x, y], [px, py]] = [at(level, i), at(level + 1, i >> 1)];
        lines += `M${x} ${y}L${px} ${py}`;
      }
    }
    return lines;
  }, [w, h]);
  const ours = good ? "#ff3f47" : "#8f8f95";
  const step = w / leaves;
  return (
    <svg aria-hidden viewBox={`0 0 ${w} ${h}`} className={`block w-full touch-pan-y ${className}`}>
      <path d={rest} stroke="rgb(255 255 255 / 0.13)" strokeWidth={1} fill="none" />
      {Array.from({ length: STEPS }, (_, level) => {
        const i = place >> level;
        const [[x, y], [px, py], [sx, sy]] = [at(level, i), at(level + 1, i >> 1), at(level, i ^ 1)];
        return (
          <g key={level} fill="none" strokeLinecap="round">
            <path d={`M${sx} ${sy}L${px} ${py}`} stroke="#ffc9a8" strokeWidth={2} />
            <path d={`M${x} ${y}L${px} ${py}`} stroke={ours} strokeWidth={5} />
          </g>
        );
      })}
      {Array.from({ length: STEPS + 1 }, (_, level) =>
        Array.from({ length: leaves >> level }, (_, i) => {
          const [x, y] = at(level, i);
          const mine = place >> level === i;
          const proof = level < STEPS && (place >> level) === (i ^ 1);
          const fill = mine ? ours : proof ? "#ffc9a8" : level === 0 ? (i < SET_SIZE ? "#77777e" : "#0b0b0c") : "#1f1f22";
          return <circle key={`${level}-${i}`} cx={x} cy={y} r={mine && level < 3 ? spots[level] + 2 : spots[level]} fill={fill} stroke={mine || proof ? "#0b0b0c" : level === 0 && i < SET_SIZE ? "none" : "rgb(255 255 255 / 0.32)"} strokeWidth={1.2} />;
        }),
      )}
      <text x={at(STEPS, 0)[0] + spots[STEPS] + 12} y={at(STEPS, 0)[1] + 6} fill="#ffffff" className="text-[17px] font-semibold">root</text>
      <text x={w / 4} y={h - 4} textAnchor="middle" fill="rgb(255 255 255 / 0.75)" className="text-[16px]">32 data shreds</text>
      <text x={(w * 3) / 4} y={h - 4} textAnchor="middle" fill="rgb(255 255 255 / 0.55)" className="text-[16px]">32 coding shreds</text>
      {Array.from({ length: SET_SIZE }, (_, i) => (
        <rect key={i} x={i * step} y={h - 78} width={step} height={62} fill="transparent" className="cursor-pointer" onClick={() => onPick(i)} />
      ))}
    </svg>
  );
}
