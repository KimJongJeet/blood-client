"use client";

import { useInView, useReducedMotion } from "motion/react";
import { type RefObject, useEffect, useState } from "react";

/** Counts through the steps of a drawing while it is in view, and rests on the last one. Without motion it stays there.
 *  The second value moves it on by hand. */
export function useTurn(place: RefObject<Element | null>, steps: number, every: number, rest = every): [step: number, go: (step: number) => void] {
  const calm = useReducedMotion();
  const seen = useInView(place, { amount: 0.35 });
  const [step, setStep] = useState(steps - 1);
  useEffect(() => {
    if (calm || !seen) return;
    const timer = setTimeout(() => setStep((step + 1) % steps), step === steps - 1 ? rest : every);
    return () => clearTimeout(timer);
  }, [calm, seen, step, steps, every, rest]);
  return [step, setStep];
}
