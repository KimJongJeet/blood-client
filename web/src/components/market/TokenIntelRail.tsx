"use client";

import { ArrowUpRight, CheckCircle } from "@phosphor-icons/react";
import { useEffect, useState } from "react";
import { elsewhere } from "@/lib/block";
import { isListed } from "@/lib/forensics/books";
import type { Group, Picture, Stake } from "@/lib/forensics/judge";
import { bundledOf, LIMITS, newOnes, standingOf } from "@/lib/forensics/report";
import { usePicture } from "@/lib/forensics/use";
import { EMPTY, isEmpty, isGone, line, part, rest, tells, UNSEEN, wallets } from "@/lib/forensics/words";
import { hasLeft } from "@/lib/left-curve";
import type { Market } from "@/lib/market";
import { AT_LEAST } from "@/lib/market-read";
import { percent } from "@/lib/money";
import type { SafetyReport } from "@/lib/more";
import { CoinInfo } from "./CoinInfo";
import { CurveTube } from "./CurveTube";
import { Tag } from "./forensics/Says";
import { SmallMap } from "./forensics/SmallMap";
import { Waiting } from "./forensics/Waiting";
import { Net } from "./Net";
import type { Place } from "./pool";

/** Keeps a line where nothing stands yet. */
const TIGHT = "\u00a0";
/** At this share of the liquidity it counts as locked. */
const LOCKED = 80;

type Props = { mint: string; market: Market | null; place: Place | null; safety: SafetyReport | null; symbol: string; onMap: (wallet: string | null) => void };

/** The rail beside the chart: who holds the coin and who belongs together, what can go wrong with it, and where to read more. */
export function TokenIntelRail({ mint, market, place, safety, symbol, onMap }: Props) {
  const [tab, setTab] = useState<"intel" | "info">("intel");
  // biome-ignore lint/correctness/useExhaustiveDependencies: another coin starts with its holders.
  useEffect(() => setTab("intel"), [mint]);
  const tax = safety?.transferFeePct || null;
  const picker = (id: typeof tab, name: string) => (
    <button type="button" role="tab" aria-selected={tab === id} onClick={() => setTab(id)} className={`relative flex h-full items-center text-[12.5px] font-semibold transition-colors ${tab === id ? "text-white" : "text-white/65 hover:text-white/90"}`}>
      {name}
      {tab === id && <span aria-hidden className="absolute inset-x-0 bottom-0 h-[2px] bg-blood" />}
    </button>
  );
  return (
    <section aria-label="Token intel and links" className="max-xl:card flex min-h-0 flex-1 flex-col overflow-hidden bg-panel xl:[container-type:size]">
      <header className="flex h-[34px] shrink-0 items-center justify-between gap-2 border-b border-white/10 px-2.5">
        <div role="tablist" aria-label="Token panel views" className="flex h-full items-center gap-3">
          {picker("intel", "Token intel")}
          {picker("info", "Info & links")}
        </div>
        <a href={elsewhere("address", mint)} target="_blank" rel="noreferrer nofollow" className="inline-flex shrink-0 items-center gap-0.5 whitespace-nowrap text-[12px] text-white/65 transition-colors hover:text-white">
          On-chain <ArrowUpRight size={12} weight="bold" />
        </a>
      </header>
      {/* On a wide screen everything stands in the room there is: the map takes what is left, and in a low window the lesser rows go. */}
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {tab === "intel" ? <Intel mint={mint} market={market} place={place} safety={safety} onMap={onMap} /> : <CoinInfo mint={mint} market={market} place={place} symbol={symbol} transferFeePct={tax} />}
      </div>
    </section>
  );
}

function Intel({ mint, market, place, safety, onMap }: Omit<Props, "symbol">) {
  const { picture, asked } = usePicture(mint, 60_000);
  const score = safety?.score ?? null;
  const tax = safety?.transferFeePct || null;
  const curve = !hasLeft(market, place) && ((market?.launchpad != null && market.curve !== null) || safety?.lockKind === "curve");
  const clean = cleanOf(market, safety, curve);

  const groups = (picture?.groups ?? []).slice(0, 8);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <Figures safety={safety} picture={picture} />
      {/* Lower than this the map is a smudge, so what stands below gives way: only as many whole rows as there is room for. In a window that has
          no room for it at all they take its place. */}
      <div className="flex overflow-hidden max-xl:h-[190px] xl:min-h-[116px] xl:flex-1 xl:basis-[116px] [@container_(height<388px)]:hidden">
        <Net of={mint} instead={null}>{picture?.bubbles.length ? <SmallMap picture={picture} onOpen={onMap} /> : picture && isEmpty(picture) ? <p className="m-auto text-[13px] text-white/60">{EMPTY}</p> : !asked && <Waiting />}</Net>
      </div>
      <div className="flex shrink-0 flex-col border-t border-white/10 px-3 py-1 xl:min-h-[33px] xl:shrink [@container_(height<388px)]:flex-1">
        <ul className="flex min-h-0 flex-col flex-wrap content-start overflow-hidden text-[12.5px] [&>li]:w-full [&>li]:shrink-0">
          {groups.map((group, i) => <GroupRow key={group.id} group={group} spare={i >= 3} onOpen={() => onMap(group.wallets[0])} />)}
          {!groups.length && picture?.searched && !picture.verdict && (
            <li className="flex min-h-[22px] items-center gap-2 text-white/85">
              <CheckCircle size={14} weight="fill" aria-hidden className="shrink-0 text-up" />
              Nobody bundled the launch
            </li>
          )}
          {picture && !picture.searched && !picture.verdict && !isEmpty(picture) && (
            <li title={UNSEEN} className="flex min-h-[22px] items-center text-white/65">Launch not seen. A bundle in it would not show.</li>
          )}
          {(clean.length > 0 || tax !== null) && (
            <li className="truncate pt-1 text-[12px] leading-tight text-white/65">
              {clean.join(" · ")}
              {tax !== null && (
                <>
                  {clean.length > 0 && <span className="mx-1 text-white/40">·</span>}
                  <span className={tax > 5 ? "text-down" : "text-accent"}>Tax {percent(tax, false)}</span>
                </>
              )}
            </li>
          )}
        </ul>
      </div>
      <div className="grid shrink-0 gap-1.5 border-t border-white/10 px-3 py-1.5">
        <div className="flex items-center gap-2.5 text-[12px] leading-none">
          <span className="shrink-0 text-white/65">Risk</span>
          <span aria-hidden className="flex h-[6px] flex-1 gap-[2px]">
            {Array.from({ length: 10 }, (_, i) => (
              <span key={i} className={`flex-1 ${score !== null && score > i * 10 ? (score > 60 ? "bg-down" : score > 30 ? "bg-accent" : "bg-up") : "bg-white/10"}`} />
            ))}
          </span>
          <span className="shrink-0 font-semibold tabular-nums text-white">
            {score === null ? <span className="font-normal text-white/45">-</span> : <>{Math.round(score)} <span className="font-normal text-white/65">/ 100</span></>}
          </span>
        </div>
        {safety && score !== null && <Weighs risks={safety.risks} seen={picture && picture.searched} />}
        {(!market || market.launchpad !== null || market.curve !== null || market.bonded !== null) && <CurveTube mint={mint} market={market} place={place} />}
      </div>
    </div>
  );
}

/** What the number is made of, the heaviest first. The pointer on one of them says how much it is. `seen`: somebody has looked at the launch, null
 *  while nobody knows that. */
const Weighs = ({ risks, seen }: { risks: SafetyReport["risks"]; seen: boolean | null }) => (
  <p className="line-clamp-2 text-pretty text-[12px] leading-[15px] text-white/85">
    {risks.length ? risks.slice(0, 3).map(({ name, says }, i) => (
      <span key={name} title={says}>{i > 0 && <span className="mx-1 text-white/40"> · </span>}{name}</span>
    )) : <span className="text-white/65">{seen === null ? TIGHT : seen ? "Nothing found against it" : "Nothing found, but the launch was not seen"}</span>}
  </p>
);

/** One group with the number that it has on the map. `spare`: it is only there while the map is not. */
const GroupRow = ({ group, spare, onOpen }: { group: Group; spare: boolean; onOpen: () => void }) => (
  <li className={spare ? "max-xl:hidden [@container_(height>=388px)]:hidden" : ""}>
    <button type="button" onClick={onOpen} title={tells(group)} className="-mx-1.5 flex min-h-[24px] w-[calc(100%+12px)] items-center gap-2 rounded-[6px] px-1.5 text-left transition-colors hover:bg-white/[0.06]">
      <Tag group={group} />
      <span className="min-w-0 flex-1 truncate leading-tight text-white/85">
        {line(group)}
      </span>
      <span className="shrink-0 font-semibold tabular-nums text-white">{isGone(group.held) ? "sold all" : `hold ${part(group.held)}`}</span>
    </button>
  </li>
);

/** Orange and red from its limits on, and green if it is nothing. */
const tone = (share: number | null, [orange, red]: Limits) =>
  share === null ? "text-white/35" : share >= red ? "text-down" : share >= orange ? "text-accent" : isGone(share) ? "text-up" : "text-white";

type Limits = readonly [number, number];

/** Six figures by one rule: large is what they have now, and below it what they had at the most. What nobody has seen says so. */
function Figures({ safety, picture }: { safety: SafetyReport | null; picture: Picture | null }) {
  const standing = picture && standingOf(picture);
  const top = standing?.top10 ?? null;
  const maker = standing?.maker ?? safety?.devPct ?? null;
  const fresh = picture && newOnes(picture);
  const blank = picture ? "not seen" : "-";
  // Where the list of trades begins later than the coin, somebody may have had more than it says.
  const isAll = !picture || isListed(picture);
  const took = (share: number, sure = isAll) => `took ${part(share)}${sure || !share ? "" : "+"}`;
  const least = isAll ? "" : `. ${AT_LEAST}`;
  /** Many wallets as one. Green is only what somebody has looked for. */
  const many = (name: string, stake: Stake | null, now: Limits, then: Limits, says: string, unseen: string, seen = true, sure = isAll) => (
    <Figure
      name={name}
      value={rest(stake?.held ?? null)}
      ink={!seen && isGone(stake?.held ?? null) ? "text-white" : tone(stake?.held ?? null, now)}
      more={stake ? (stake.wallets ? `${stake.wallets} ${took(stake.took, sure)}` : "none") : blank}
      moreInk={hot(stake?.took ?? 0, then)}
      says={stake || !picture ? says + (sure ? "" : least) : `${UNSEEN}, so ${unseen}`}
    />
  );
  return (
    <dl className="grid shrink-0 grid-cols-3 gap-px bg-white/10">
      <Figure name="Top 10" value={part(top)} ink={tone(top, LIMITS.top10)} more={standing?.top1 ? `largest ${part(standing.top1)}` : picture ? "none" : "-"} moreInk={hot(standing?.top1 ?? 0, LIMITS.top1)} says="What the ten largest holders have now, and the largest of them alone. Pools and locks are none of them" />
      <Figure name="Dev" value={part(maker)} ink={tone(maker, LIMITS.maker)} more={picture?.makerTook == null ? blank : took(picture.makerTook)} moreInk={hot(picture?.makerTook ?? 0, LIMITS.maker)} says={picture && picture.makerTook === null ? `What the creator has now. ${UNSEEN}, so nobody can say what it took` : `What the creator has now, and the most that it had${least}`} />
      {many("Snipers", picture && picture.snipers, LIMITS.snipers, LIMITS.snipers, "What those who bought in the first moments have now, and the most that they had together", "nobody can say who was there first", picture?.watched)}
      {many("Bundled", picture && bundledOf(picture), LIMITS.left, LIMITS.maker, "What those who bought in one transaction or in one bundle have now, and what they bought like that", "a bundle in the launch would not show", picture?.searched, true)}
      {many("Linked", picture && picture.linked, LIMITS.linked, LIMITS.linked, "What wallets have now that sent each other coins or were paid by the same one, and the most that they had together", "nobody can say who belongs together", picture?.searched)}
      <Figure name="Fresh" value={rest(fresh?.held ?? null)} ink={tone(fresh?.held ?? null, LIMITS.fresh)} more={fresh ? (fresh.wallets.length ? wallets(fresh.wallets.length) : "none") : blank} says={fresh || !picture ? "What wallets have that got their first SOL less than a day before they bought" : "Nobody has seen who gave its holders their first SOL"} />
    </dl>
  );
}

/** What was taken is only loud if it was much. */
const hot = (share: number, [orange, red]: Limits) => (share >= red ? "text-down" : share >= orange ? "text-accent" : "text-white/65");

const Figure = ({ name, value, ink, more, moreInk = "text-white/65", says }: { name: string; value: string; ink: string; more: string; moreInk?: string; says: string }) => (
  <div title={says} className="flex min-w-0 flex-col items-center bg-panel px-1 py-1 text-center">
    <dt className="max-w-full truncate text-[12px] leading-none text-white/65">{name}</dt>
    <dd className={`mt-0.5 text-[13.5px] font-semibold leading-tight tabular-nums ${ink}`}>{value}</dd>
    <dd className={`mt-0.5 w-full truncate text-[12px] leading-none tabular-nums ${more === "-" || more === "not seen" ? "text-white/45" : moreInk}`}>{more}</dd>
  </div>
);

/** What nobody can do any more with this coin. */
function cleanOf(market: Market | null, safety: SafetyReport | null, curve: boolean): string[] {
  const [mint, freeze] = [safety?.mintable ?? market?.mintable, safety?.freezable ?? market?.freezable];
  const { locked = null, lockKind = null, mutable = null } = safety ?? {};
  const items = mint === false && freeze === false ? ["Mint & freeze revoked"] : mint === false ? ["Mint revoked"] : freeze === false ? ["Freeze revoked"] : [];
  if (curve) items.push("Bonding curve");
  else if (locked !== null && locked >= LOCKED) items.push(lockKind === "burned" ? "LP burned" : "LP locked");
  if (mutable === false) items.push("Immutable");
  return items;
}
