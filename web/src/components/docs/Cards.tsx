import Link from "next/link";
import { ART, GRID } from "@/lib/docs/art";
import { CHAPTERS, hrefOf } from "@/lib/docs/chapters";
import { INK } from "@/lib/pixels";

/** Every chapter but this one, with its picture. */
export function Cards({ except }: { except: string }) {
  return (
    <ul className="grid gap-4 sm:grid-cols-2">
      {CHAPTERS.filter(({ slug }) => slug !== except).map(({ slug, name, lead }) => {
        const art = ART[slug]();
        const left = Math.min(...art.map(([x]) => x));
        const wide = Math.max(...art.map(([x]) => x)) - left + 1;
        return (
          <li key={slug}>
            <Link href={hrefOf(slug)} className="card group flex h-full items-start gap-5 p-5 transition-colors hover:border-accent hover:bg-blood/15">
              <svg aria-hidden viewBox={`${left} 0 ${wide} ${GRID[1]}`} className="h-[74px] w-[104px] shrink-0">
                {art.map(([x, y, full], i) => <rect key={i} x={+(x + 0.13).toFixed(2)} y={+(y + 0.13).toFixed(2)} width="0.74" height="0.74" fill={INK[Math.round(4 + full * 6)]} />)}
              </svg>
              <span className="min-w-0">
                <span className="mt-1 block font-display text-[23px] leading-[1.13]">{name}</span>
                <span className="mt-2 line-clamp-3 block text-[16px] leading-[1.5] text-white/65">{lead}</span>
              </span>
            </Link>
          </li>
        );
      })}
    </ul>
  );
}
