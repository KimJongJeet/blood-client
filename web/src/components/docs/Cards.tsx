import Link from "next/link";
import { CHAPTERS, hrefOf, stillOf } from "@/lib/docs/chapters";

/** Every chapter but this one: its picture and its name. */
export function Cards({ except }: { except: string }) {
  return (
    <ul className="grid grid-cols-2 gap-3 sm:grid-cols-3 sm:gap-4">
      {CHAPTERS.filter(({ slug }) => slug !== except).map(({ slug, name }) => (
        <li key={slug}>
          <Link href={hrefOf(slug)} className="card group flex h-full flex-col overflow-hidden transition-colors hover:border-accent hover:bg-blood/15">
            {/* eslint-disable-next-line @next/next/no-img-element -- pixels must stay pixels */}
            <img src={stillOf(slug)} alt="" width={116} height={120} fetchPriority="low" className="h-auto w-full [image-rendering:pixelated]" />
            <span className="px-3.5 py-3 font-display text-[18px] leading-[1.13] sm:px-5 sm:py-4 sm:text-[22px]">{name}</span>
          </Link>
        </li>
      ))}
    </ul>
  );
}
