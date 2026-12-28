import { ArrowLeft, ArrowRight, Hash } from "@phosphor-icons/react/dist/ssr";
import Link from "next/link";
import { Banner } from "@/components/Banner";
import { ART } from "@/lib/docs/art";
import { beside, type Chapter as About, chapterOf, hrefOf, type PartOf, type Slug } from "@/lib/docs/chapters";
import { OnThisPage } from "./OnThisPage";

/** A chapter with its banner, its headings on the right, and the ways on at its foot. */
export function Chapter({ slug, children }: { slug: Slug; children: React.ReactNode }) {
  const chapter = chapterOf(slug)!;
  return (
    <main>
      <Banner title={chapter.title} lead={chapter.lead} cells={ART[slug]()} />
      <div className="mt-10 grid gap-x-11 xl:grid-cols-[minmax(0,1fr)_188px]">
        <article className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-14">
          {children}
          <Foot slug={slug} />
        </article>
        <OnThisPage parts={chapter.parts} />
      </div>
    </main>
  );
}

/** Gives a chapter its `Part`: a section under one of the headings listed for it in `lib/docs/chapters.ts`. */
export function partsOf<S extends Slug>(slug: S) {
  const titles = new Map(chapterOf(slug)!.parts);
  return function Part({ id, children }: { id: PartOf<S>; children: React.ReactNode }) {
    return (
      <section aria-labelledby={id} className="grid grid-cols-[minmax(0,1fr)] gap-5">
        <h2 id={id} className="scroll-mt-28 font-display text-[clamp(1.9rem,3vw,2.25rem)] leading-[1.13]">
          <a href={`#${id}`} className="group/anchor inline-flex items-center gap-2">
            {titles.get(id)}
            <Hash aria-hidden size={24} weight="bold" className="-mt-1.5 text-[#ff5a55] opacity-0 transition-opacity group-hover/anchor:opacity-100" />
          </a>
        </h2>
        {children}
      </section>
    );
  };
}

function Foot({ slug }: { slug: string }) {
  const [before, after] = beside(slug);
  return (
    <nav aria-label="Chapters before and after" className="grid gap-4 sm:grid-cols-2">
      {before ? <Way chapter={before} /> : <span className="max-sm:hidden" />}
      {after && <Way chapter={after} onward />}
    </nav>
  );
}

function Way({ chapter, onward }: { chapter: About; onward?: boolean }) {
  const Arrow = onward ? ArrowRight : ArrowLeft;
  return (
    <Link href={hrefOf(chapter.slug)} className={`card group flex items-center gap-4 px-6 py-5 transition-colors hover:border-accent hover:bg-blood/15 ${onward ? "justify-between" : ""}`}>
      {!onward && <Arrow size={26} weight="bold" className="shrink-0 text-[#ff5a55] transition-transform group-hover:-translate-x-1" />}
      <span className={onward ? "" : "ml-auto text-right"}>
        <span className="block text-[16px] text-white/60">{onward ? "Next" : "Previous"}</span>
        <span className="mt-1.5 block font-display text-[24px] leading-[1.13]">{chapter.name}</span>
      </span>
      {onward && <Arrow size={26} weight="bold" className="shrink-0 text-[#ff5a55] transition-transform group-hover:translate-x-1" />}
    </Link>
  );
}
