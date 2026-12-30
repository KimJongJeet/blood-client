import Link from "next/link";
import { ART, GRID } from "@/lib/docs/art";
import { CHAPTERS, hrefOf } from "@/lib/docs/chapters";
import { INK } from "@/lib/pixels";

/** Every chapter but this one as a picture with its name. */
export function Cards({ except }: { except: string }) {
  return (
    <ul className="grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-3">
      {CHAPTERS.filter(({ slug }) => slug !== except).map(({ slug, name }) => {
        const art = ART[slug]();
        const left = Math.min(...art.map(([x]) => x));
        const wide = Math.max(...art.map(([x]) => x)) - left + 1;
        return (
          <li key={slug}>
            <Link href={hrefOf(slug)} className="card group flex h-full flex-col gap-4 p-4 transition-colors hover:border-accent hover:bg-blood/15 sm:gap-5 sm:p-6">
              <svg aria-hidden viewBox={`${left} 0 ${wide} ${GRID[1]}`} className="h-[84px] w-full transition-transform duration-300 group-hover:scale-[1.04] sm:h-[112px]">
                {art.map(([x, y, full], i) => <rect key={i} x={+(x + 0.13).toFixed(2)} y={+(y + 0.13).toFixed(2)} width="0.74" height="0.74" fill={INK[Math.round(4 + full * 7)]} />)}
              </svg>
              <span className="mt-auto font-display text-[19px] leading-[1.13] sm:text-[23px]">{name}</span>
            </Link>
          </li>
        );
      })}
    </ul>
  );
}
