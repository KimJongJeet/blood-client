import Link from "next/link";
import { type Picture, PICTURES } from "@/lib/art";
import { Pixels } from "./Pixels";

const CARDS: [href: string, picture: Picture, name: string][] = [
  ["/rpc", "reach", "Blood RPC"],
  ["/screener", "screener", "Screener"],
  ["/explorer", "verify", "Explorer"],
  ["/bank", "bank", "Blood bank"],
  ["/pools", "pools", "Pools"],
  ["/studio", "source", "Studio"],
  ["/nodes", "nodes", "Nodes"],
  ["/pulse", "pulse", "Pulse"],
];

/** The way to the other pages: a picture and a name for each. */
export function Explore() {
  return (
    <section className="mt-14">
      <h2 className="font-display text-[34px] leading-[1.13]">Look around</h2>
      <ul className="mt-5 grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-4">
        {CARDS.map(([href, picture, name]) => (
          <li key={href}>
            <Link href={href} className="card group relative flex flex-col items-center overflow-hidden rounded-[18px] bg-[radial-gradient(circle_at_50%_38%,#3a0b14,transparent_68%)] px-4 pb-6 pt-9 transition-colors hover:border-blood focus-visible:border-blood">
              <span aria-hidden className="runs absolute inset-x-0 top-0 -translate-y-full transition-transform duration-300 ease-out group-hover:translate-y-0 group-focus-visible:translate-y-0" />
              <Pixels art={PICTURES[picture]} className="h-[99px] w-[108px] transition-transform duration-300 ease-out group-hover:-translate-y-1 sm:h-[132px] sm:w-[144px]" />
              <h3 className="mt-6 text-center font-display text-[21px] leading-tight sm:text-[25px]">{name}</h3>
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}
