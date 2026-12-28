"use client";

import { Star as Shape } from "@phosphor-icons/react";
import { star, useWatched } from "@/lib/watch";

/** Puts a coin on the watchlist, and takes it off again. */
export function Star({ mint, name, size = 15, className, children }: { mint: string; name: string; size?: number; className: string; children?: (on: boolean) => React.ReactNode }) {
  const on = useWatched().includes(mint);
  return (
    <button type="button" onClick={() => star(mint)} aria-pressed={on} aria-label={`${name} on the watchlist`} title={on ? "Take it off the watchlist" : "Put it on the watchlist"} className={`${className} ${on ? "!text-accent" : ""}`}>
      <Shape size={size} weight={on ? "fill" : "bold"} />
      {children?.(on)}
    </button>
  );
}
