"use client";

import { Fragment, useRef, useState } from "react";
import { Button } from "@/components/Button";
import { askRpc } from "@/lib/ask-rpc";
import { GROTH16 } from "@/lib/groth";
import { usePixels } from "@/lib/use-pixels";

/** The proof itself: 64, 128 and 64 bytes for its three points. */
const BYTES = Object.values(GROTH16.proof).flatMap((point) => [...atob(point)].map((byte) => byte.charCodeAt(0)));
const WIDE = 32;
/** Pixels from one byte to the next. */
const STEP = 6;
/** Seconds that the light needs to run through all of them. */
const SWEEP = 0.9;

type Verdict = { sum: number; valid: boolean; ms: number };

/** The same proof for another number behind the equals sign. */
const proofFor = (sum: number) => ({ ...GROTH16, publicInputs: [btoa(String.fromCharCode(...Array.from({ length: 32 }, (_, i) => (i === 31 ? sum : 0))))] });

/** A real proof that our node checks when somebody asks, and that no longer holds as soon as one number is another. */
export function Check({ onHeld }: { onHeld: () => void }) {
  const [verdict, setVerdict] = useState<Verdict | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const asked = useRef(-9);
  const holds = useRef<boolean | null>(null);

  // As wide as the words above it, a pixel of dark between two bytes.
  const canvas = usePixels((width) => width / (WIDE * STEP - 1), 24, (field, seconds) => {
    const at = ((seconds - asked.current) / SWEEP) * BYTES.length;
    BYTES.forEach((byte, i) => {
      const [x, y] = [(i % WIDE) * STEP, Math.floor(i / WIDE) * STEP];
      const light = Math.max(0, 1 - Math.abs(at - i) / 26);
      const known = holds.current === null || i > at ? 0 : holds.current ? 2 : -3;
      const ink = 3 + Math.round((byte / 255) * 6) + known;
      field.rect(x, y, STEP - 1, STEP - 1, Math.max(1, Math.min(13, Math.round(ink + (13 - ink) * light))));
    });
  });

  const check = async (sum: number) => {
    setProblem(null);
    holds.current = null;
    asked.current = performance.now() / 1000;
    const answer = await askRpc("blood_verifyGroth16", [proofFor(sum)]);
    const result = answer.result as { valid: boolean; verifyUs: number } | undefined;
    if (!result) return setProblem(answer.problem);
    holds.current = result.valid;
    setVerdict({ sum, valid: result.valid, ms: result.verifyUs / 1000 });
    if (result.valid) onHeld();
  };

  return (
    <section className="card flex flex-col p-5 sm:p-8">
      <h2 className="font-display text-[28px] leading-[1.13]">Check a proof</h2>
      <p className="mt-4 text-[17px] leading-relaxed text-white/75">It proves that somebody knows the x in x³ + x + 5 = 35, and does not tell it. These are its 256 bytes.</p>
      <div className="relative mt-5 aspect-[191/47] overflow-hidden"><canvas ref={canvas} aria-hidden className="absolute left-0 top-0 [image-rendering:pixelated]" /></div>
      <dl className="mt-5 grid grid-cols-[2rem_minmax(0,1fr)] gap-y-1.5 font-mono text-[15px] text-white/75">
        {Object.entries(GROTH16.proof).map(([name, point]) => <Fragment key={name}><dt className="text-white/50">{name}</dt><dd className="truncate" title={point}>{point}</dd></Fragment>)}
      </dl>
      <div className="mt-6 flex flex-wrap gap-3">
        <Button onClick={() => void check(35)}>Check it</Button>
        <Button onClick={() => void check(36)} look="quiet">With 36 instead</Button>
      </div>
      <p aria-live="polite" className="mt-auto flex min-h-[64px] flex-wrap items-baseline gap-x-4 pt-6">
        {problem ?? (verdict && (
          <>
            <span className={`figures text-[38px] ${verdict.valid ? "" : "text-accent"}`}>{verdict.valid ? "It holds" : "It fails"}</span>
            <span className="text-[17px] text-white/65">for {verdict.sum}, checked by our node in {verdict.ms.toFixed(1)} ms</span>
          </>
        ))}
      </p>
    </section>
  );
}
