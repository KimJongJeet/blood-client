"use client";

import { ArrowLeft, ArrowRight, ArrowUpRight, Check, Copy, DiscordLogo, GlobeSimple, type Icon, SealCheck, TelegramLogo, XLogo } from "@phosphor-icons/react";
import Link from "next/link";
import { elsewhere } from "@/lib/block";
import { buyAt } from "@/lib/coin";
import { plain, short } from "@/lib/format";
import type { Market } from "@/lib/market";
import { dollars } from "@/lib/money";
import type { Token } from "@/lib/token";
import { Star } from "../screener/Star";
import { Change, Face, Price, Quiet, safe, Tick, useCopy } from "./parts";
import type { Place } from "./pool";

const CHIP = "flex h-9 items-center gap-1.5 whitespace-nowrap rounded-[10px] border border-white/15 px-3 text-[15px] font-semibold text-white/85 transition-colors hover:border-accent/60 hover:bg-[#2b070c] hover:text-white";

export const fromPump = (market: Market | null) => /pump/i.test(market?.launchpad ?? "");

/** Who the coin is and what it costs. */
export function Head({ mint, market, token, place }: { mint: string; market: Market | null; token: Token | null; place: Place | null }) {
  const [name, symbol] = [plain(market?.name ?? token?.name ?? "", 60) || "-", plain(market?.symbol ?? token?.symbol ?? "", 20)];
  const [site, x, telegram, discord] = [safe(market?.links.site), safe(market?.links.x), safe(market?.links.telegram), safe(market?.links.discord)];
  const change = market?.stats["24h"].change;
  return (
    <section aria-label={name} className="card overflow-hidden">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-4 p-4 sm:px-5">
        <Link href="/screener" aria-label="Back to the screener" className="grid size-11 shrink-0 place-items-center rounded-[11px] border border-white/15 text-white/85 transition-colors hover:border-accent/60 hover:bg-[#2b070c] hover:text-white">
          <ArrowLeft size={20} weight="bold" />
        </Link>
        <Face sources={[market?.icon, token?.image, fromPump(market) ? `https://images.pump.fun/coin-image/${mint}?variant=86x86` : null]} className="size-[58px] rounded-[13px]" />
        <div className="min-w-0 flex-1">
          <h1 title={name} className="flex items-center gap-2 font-display text-[26px] leading-[1.2] sm:text-[28px]">
            <span className="truncate"><Quiet>{name}</Quiet></span>
            {market?.verified && <span title="On the list of verified coins" className="shrink-0"><SealCheck size={22} weight="fill" aria-label="Verified" /></span>}
          </h1>
          <p className="mt-0.5 min-h-6 truncate text-[16px] font-semibold text-white/60">
            {symbol && <span className="text-white/90">{symbol}</span>}
            {place?.symbol && <> / {place.symbol}</>}
            {place?.dex && <span className="font-medium max-sm:hidden"> on {place.dex}</span>}
            {market?.mayhem && <span className="font-medium">, mayhem mode</span>}
          </p>
        </div>
        <dl className="flex gap-x-4 max-lg:w-full max-lg:justify-between sm:gap-x-7 lg:text-right">
          <div>
            <dt className="text-[14px] text-white/60">Price</dt>
            <dd className="mt-1 text-[22px] font-semibold leading-8 tabular-nums sm:text-[28px]"><Tick value={market?.price}><Price of={market?.price} /></Tick></dd>
          </div>
          <div>
            <dt className="text-[14px] text-white/60">Market cap</dt>
            <dd className="mt-1 text-[22px] font-semibold leading-8 tabular-nums sm:text-[28px]"><Tick value={market?.cap}><Quiet>{dollars(market?.cap)}</Quiet></Tick></dd>
          </div>
          <div>
            <dt className="text-[14px] text-white/60">24 hours</dt>
            <dd className="mt-1 text-[22px] font-semibold leading-8 sm:text-[28px]"><Change of={change} /></dd>
          </div>
        </dl>
      </div>
      {/* What a stranger gave for links comes later: the address does not move when it does. */}
      <div className="flex flex-wrap items-center gap-2 border-t border-white/10 bg-white/[0.03] px-4 py-2.5 max-sm:min-h-[101px] max-sm:content-start sm:px-5">
        {site && <Way href={site} icon={GlobeSimple}>Website</Way>}
        {x && <Way href={x} icon={XLogo} bare>X</Way>}
        {telegram && <Way href={telegram} icon={TelegramLogo}>Telegram</Way>}
        {discord && <Way href={discord} icon={DiscordLogo} bare>Discord</Way>}
        {fromPump(market) && <Way href={buyAt(mint)}>pump.fun</Way>}
        <div className="flex gap-2 max-sm:order-first max-sm:w-full sm:ml-auto">
          <Star mint={mint} name={symbol || name} size={17} className={CHIP}>{(on) => <span className="max-md:sr-only">{on ? "Watching" : "Watch"}</span>}</Star>
          <Address mint={mint} />
          <Way href={elsewhere("address", mint)}>Explorer</Way>
        </div>
      </div>
      {market?.copies && market.copies !== mint && (
        <p className="flex flex-wrap items-center gap-x-4 border-t border-blood/50 bg-blood/15 px-4 py-1.5 text-[15px] sm:px-5">
          This coin seems to pretend to be another one.
          <Link href={`/screener/${market.copies}`} className="group flex min-h-9 items-center gap-1.5 font-semibold text-accent transition-colors hover:text-white">See the other one <ArrowRight size={16} weight="bold" className="transition-transform group-hover:translate-x-1" /></Link>
        </p>
      )}
    </section>
  );
}

/** A link that leaves the site: its icon, or an arrow behind its name. */
function Way({ href, icon: Before, bare = false, children }: { href: string; icon?: Icon; bare?: boolean; children: React.ReactNode }) {
  return (
    <a href={href} target="_blank" rel="noreferrer nofollow" className={CHIP}>
      {Before && <Before size={18} weight="bold" />}
      <span className={bare ? "sr-only" : Before ? "max-sm:sr-only" : ""}>{children}</span>
      {!Before && <ArrowUpRight size={15} weight="bold" className="text-white/60" />}
    </a>
  );
}

function Address({ mint }: { mint: string }) {
  const [copied, copy] = useCopy(mint);
  return (
    <button type="button" onClick={copy} aria-label={copied ? "Copied" : `Copy the address ${mint}`} className={`${CHIP} ${copied ? "!text-accent" : ""}`}>
      <span className="font-mono text-[14px] font-medium">{short(mint, 6)}</span>
      {copied ? <Check size={17} weight="bold" /> : <Copy size={17} weight="bold" />}
    </button>
  );
}
