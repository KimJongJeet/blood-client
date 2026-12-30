"use client";

import { type RefObject, useEffect, useState } from "react";
import { inSight } from "./in-sight";

/** So many pixels away something should be ready. */
const NEAR = "300px";

/** Whether somebody can see the element, or is about to. */
export function useInSight(place: RefObject<HTMLElement | null>): boolean {
  const [seen, setSeen] = useState(true);
  useEffect(() => {
    if (!place.current) return;
    const watch = new IntersectionObserver((entries) => setSeen(inSight(entries)), { rootMargin: NEAR });
    watch.observe(place.current);
    return () => watch.disconnect();
  }, [place]);
  return seen;
}
