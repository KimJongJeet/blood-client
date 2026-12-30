import { ArrowRight, ArrowUpRight } from "@phosphor-icons/react/dist/ssr";
import Link from "next/link";
import { type Picture, PICTURES } from "@/lib/art";
import { Pixels } from "./Pixels";

const CARDS: [href: string, picture: Picture, name: string, says: string][] = [
  ["/rpc", "reach", "Blood RPC", "Blood-first NVMe JSON-RPC 2.0 (70+ methods), Prophet direct QUIC writes, Token DAS, and native WebSocket."],
  ["/screener", "screener", "Live Screener", "Blood-first launches, live pairs, OHLCV charts, and one-click Quick Buy at 0% swap fee."],
  ["/explorer", "verify", "Block Explorer", "Verified blocks, transactions, wallet X-rays, terminal attribution, and live SOL funding trails."],
  ["/bank", "bank", "Blood Bank", "On-chain fee ledger tracking creator fee inflows, automated coin buybacks, and node spend."],
];

/** The way to four flagship pages. */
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
        {CARDS.map(([href, picture, name, says]) => (
          <li key={href}>
            <Link href={href} className="card group relative flex h-full flex-col overflow-hidden rounded-[16px] p-6 transition-colors hover:border-blood focus-visible:border-blood">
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
