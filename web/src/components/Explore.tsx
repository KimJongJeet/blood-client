import { ArrowRight, ArrowUpRight } from "@phosphor-icons/react/dist/ssr";
import Link from "next/link";
import { type Picture, PICTURES } from "@/lib/art";
import { Pixels } from "./Pixels";

const CARDS: [picture: Picture, name: string, says: string][] = [
  ["bank", "Blood bank", "What comes in as fees, what it buys back and what it pays for."],
  ["pulse", "Pulse", "One heartbeat a second, as tall as the packets that came in."],
  ["clients", "Blood count", "Which client the network runs, one tube for each of them."],
  ["reach", "Reach", "Every node, placed by how long its answer takes to come back."],
];

/** The way to four other pages. */
export function Explore() {
  return (
    <section className="mt-14">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <h2 className="font-display text-[34px] leading-[1.13]">Explore Blood Client</h2>
        <Link href="/source" className="group flex items-center gap-2 text-[17px] font-semibold text-accent transition-colors hover:text-white">
          Read the source <ArrowRight size={18} weight="bold" className="transition-transform group-hover:translate-x-1" />
        </Link>
      </div>
      <ul className="mt-5 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {CARDS.map(([picture, name, says]) => (
          <li key={picture}>
            <Link href={`/${picture}`} className="card group relative flex h-full flex-col overflow-hidden rounded-[16px] p-6 transition-colors hover:border-blood focus-visible:border-blood">
              <span aria-hidden className="runs absolute inset-x-0 top-0 -translate-y-full transition-transform duration-300 ease-out group-hover:translate-y-0 group-focus-visible:translate-y-0" />
              <Pixels art={PICTURES[picture]} className="h-[66px] w-[72px]" />
              <h3 className="mt-6 flex items-center justify-between gap-3 font-display text-[23px] leading-tight">
                {name} <ArrowUpRight size={20} weight="bold" className="shrink-0 text-accent transition-transform group-hover:-translate-y-0.5 group-hover:translate-x-0.5" />
              </h3>
              <p className="mt-2 text-[16px] leading-[1.55] text-white/70">{says}</p>
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}
