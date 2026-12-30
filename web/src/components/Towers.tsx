"use client";

import Link from "next/link";
import { type CSSProperties, type ReactNode, useEffect, useState } from "react";
import type { Spot, Standing } from "@/lib/towers";

type Laid = { frame: CSSProperties; stone: CSSProperties };

/** Where the towers of a picture stand on the page, as parts of the picture. Empty until it was painted. */
export function useTowers(show: { towers: Standing[]; built?: (width: number, height: number) => void; stale: boolean }): Laid[] {
  const [spots, setSpots] = useState<Laid[]>([]);
  useEffect(() => {
    show.built = (width, height) => {
      const lay = ({ left, top, wide, high }: Spot): CSSProperties => ({ left: `${(left / width) * 100}%`, top: `${(top / height) * 100}%`, width: `${(wide / width) * 100}%`, height: `${(high / height) * 100}%` });
      setSpots(show.towers.map(({ frame, stone }) => ({ frame: lay(frame), stone: lay(stone) })));
    };
    show.stale = true;
  }, [show]);
  return spots;
}

/** What the page lays over a tower: a picture into its frame, and on the stone a word with a name under it. */
export const Tower = ({ spot, href, word, name, title, children }: { spot: Laid; href: string; word: string; name: string; title?: string; children?: ReactNode }) => (
  <Link href={href} prefetch={false} title={title} aria-label={`${word} ${name}`} className="group">
    <span className="absolute" style={spot.frame}>{children}</span>
    <span className="absolute flex flex-col items-center justify-center text-[15px] leading-[1.25] sm:text-[17px]" style={spot.stone}>
      <span className="text-white/65">{word}</span>
      <span className="max-w-full truncate px-1 font-semibold tabular-nums transition-colors group-hover:text-accent sm:text-[19px]">{name}</span>
    </span>
  </Link>
);
