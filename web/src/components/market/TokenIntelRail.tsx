"use client";

import { ArrowUpRight, CheckCircle, WarningCircle } from "@phosphor-icons/react";
import { useEffect, useState } from "react";
import { elsewhere } from "@/lib/block";
import type { Group, Picture } from "@/lib/forensics/judge";
import { whoIs } from "@/lib/forensics/known";
import { newOnes, standingOf } from "@/lib/forensics/report";
import { usePicture } from "@/lib/forensics/use";
import { EMPTY, how, isEmpty, isGone, line, part, rest, wallets } from "@/lib/forensics/words";
import { hasLeft } from "@/lib/left-curve";
import type { Market } from "@/lib/market";
import { percent } from "@/lib/money";
import type { SafetyReport, SafetyRisk } from "@/lib/more";
import { CoinInfo } from "./CoinInfo";
import { CurveTube } from "./CurveTube";
import { Tag } from "./forensics/Says";
import { SmallMap } from "./forensics/SmallMap";
import { Waiting } from "./forensics/Waiting";
import { Net } from "./Net";
import type { Place } from "./pool";

/** What the figures and the map above say already. */
const SAID_ABOVE = /top 10|^creator (holds|share)|^high creator|sniper|^new wallets|^linked wallets|^launch (bundle|was)/i;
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
  const { picture, asked } = usePicture(mint);
  const score = safety?.score ?? null;
  const tax = safety?.transferFeePct || null;
  const curve = !hasLeft(market, place) && ((market?.launchpad != null && market.curve !== null) || safety?.lockKind === "curve");
  const clean = cleanOf(market, safety, curve);

  // First what is bad, then the groups, then the rest, as far as there is room.
  const risks = (safety?.risks ?? []).filter(({ name }) => !SAID_ABOVE.test(name));
  const rows = [
    ...risks.filter(({ bad }) => bad).map((risk) => <RiskRow key={risk.name} risk={risk} />),
    ...(picture?.groups ?? []).map((group) => <GroupRow key={group.id} group={group} onOpen={() => onMap(group.wallets[0])} />),
    ...risks.filter(({ bad }) => !bad).map((risk) => <RiskRow key={risk.name} risk={risk} />),
  ].slice(0, 8);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <Figures market={market} safety={safety} picture={picture} />
      {/* Lower than 110 px the map is a smudge. There the groups have its room, as many whole rows as it holds. */}
      <div className="flex overflow-hidden max-xl:h-[190px] xl:min-h-0 xl:flex-1 xl:basis-0 [@container_(height<340px)]:hidden">
        <Net of={mint} instead={null}>{picture?.bubbles.length ? <SmallMap picture={picture} onOpen={onMap} /> : picture && isEmpty(picture) ? <p className="m-auto text-[13px] text-white/60">{EMPTY}</p> : !asked && <Waiting />}</Net>
      </div>
      <div className="flex shrink-0 flex-col border-t border-white/10 px-3 py-1 [@container_(height<340px)]:min-h-0 [@container_(height<340px)]:flex-1">
        <ul className="text-[12.5px] max-xl:[&>li:nth-child(n+4)]:hidden [@container_(height<340px)]:flex [@container_(height<340px)]:min-h-0 [@container_(height<340px)]:flex-1 [@container_(height<340px)]:flex-col [@container_(height<340px)]:flex-wrap [@container_(height<340px)]:content-start [@container_(height<340px)]:overflow-hidden [@container_(height>=340px)]:[&>li:nth-child(n+4)]:hidden [@container_(340px<=height<388px)]:[&>li:nth-child(n+3)]:hidden [@container_(340px<=height<364px)]:[&>li:nth-child(n+2)]:hidden [&>li]:w-full [&>li]:shrink-0">
          {rows}
          {!rows.length && picture?.watched && !picture.verdict && (
            <li className="flex min-h-[22px] items-center gap-2 text-white/85">
              <CheckCircle size={14} weight="fill" aria-hidden className="shrink-0 text-up" />
              Nobody bundled the launch
            </li>
          )}
        </ul>
        {(clean.length > 0 || tax !== null) && (
          <p className="shrink-0 truncate pt-1 text-[12px] leading-tight text-white/65 [@container_(height<262px)]:hidden [@container_(340px<=height<406px)]:hidden">
            {clean.join(" · ")}
            {tax !== null && (
              <>
                {clean.length > 0 && <span className="mx-1 text-white/40">·</span>}
                <span className={tax > 5 ? "text-down" : "text-accent"}>Tax {percent(tax, false)}</span>
              </>
            )}
          </p>
        )}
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
        <CurveTube mint={mint} market={market} place={place} />
      </div>
    </div>
  );
}

const RiskRow = ({ risk: { name, says, bad } }: { risk: SafetyRisk }) => (
  <li title={says || undefined} className="flex min-h-[22px] items-center gap-2">
    <WarningCircle size={14} weight="fill" aria-label={bad ? "High risk" : "Warning"} className={`shrink-0 ${bad ? "text-down" : "text-accent"}`} />
    <span className="min-w-0 flex-1 truncate leading-tight text-white/90">{name}</span>
  </li>
);

/** One group with the number that it has on the map. */
const GroupRow = ({ group, onOpen }: { group: Group; onOpen: () => void }) => (
  <li>
    <button type="button" onClick={onOpen} title={`${wallets(group.wallets.length)} ${how(group)}`} className="-mx-1.5 flex min-h-[24px] w-[calc(100%+12px)] items-center gap-2 rounded-[6px] px-1.5 text-left transition-colors hover:bg-white/[0.06]">
      <Tag group={group} />
      <span className="min-w-0 flex-1 truncate leading-tight text-white/85">
        {line(group)}
      </span>
      <span className="shrink-0 font-semibold tabular-nums text-white">{isGone(group.held) ? "sold all" : `holds ${part(group.held)}`}</span>
    </button>
  </li>
);

/** Red from `bad` on, orange from `warn` on, green if it is nothing. */
const tone = (share: number | null, warn: number, bad: number) =>
  share === null ? "text-white/35" : share >= bad ? "text-down" : share >= warn ? "text-accent" : isGone(share) ? "text-up" : "text-white";

function Figures({ market, safety, picture }: { market: Market | null; safety: SafetyReport | null; picture: Picture | null }) {
  const standing = picture && standingOf(picture);
  const top = standing?.top10 ?? market?.top ?? safety?.top10Pct ?? null;
  const maker = standing?.maker ?? market?.dev ?? safety?.devPct ?? null;
  const snipers = standing ? standing.snipers : (market?.snipers ?? safety?.snipersPct ?? null);
  const payer = picture?.origin.map(({ address }) => whoIs(address)).find(Boolean) ?? null;
  const found = picture?.verdict ?? null;
  // Whoever got the coins from those who bundled holds them for them.
  const left = found && found.held + found.passed;
  const groups = picture?.groups ?? [];
  const linked = picture ? groups.reduce((sum, { held }) => sum + held, 0) : null;
  const fresh = picture && newOnes(picture);
  return (
    <dl className="grid shrink-0 grid-cols-3 gap-px bg-white/10">
      <Figure name="Top 10" value={part(top)} ink={tone(top, 35, 55)} says="What the ten largest holders have, without pools and locks" />
      <Figure
        name="Creator"
        value={part(maker)}
        ink={tone(maker, 5, 15)}
        more={payer ? `via ${payer.label}` : undefined}
        moreInk={payer?.kind === "mixer" ? "text-down" : payer?.kind === "bridge" ? "text-accent" : undefined}
        says={`What the creator still holds${payer ? `. Its first SOL came from ${payer.label}` : ""}`}
      />
      <Figure name="Snipers" value={part(snipers)} ink={tone(snipers, 10, 25)} says="What those who bought in the first moments still hold" />
      <Figure
        name="Bundled"
        value={found ? part(found.took) : picture?.watched ? "0%" : "-"}
        ink={found ? "text-white" : picture?.watched ? "text-up" : "text-white/35"}
        more={left !== null ? `holds ${rest(left)}` : picture?.watched ? "nobody" : "-"}
        moreInk={left !== null ? tone(left, 2, 8) : undefined}
        says={found ? `${wallets(found.wallets)} bundled ${part(found.took)} at the launch, and this is what they hold of it now` : "Bought together at the launch"}
      />
      <Figure name="Linked" value={rest(linked)} ink={tone(linked, 6, 15)} more={picture ? `${groups.length} ${groups.length === 1 ? "group" : "groups"}` : "-"} says="What all wallets hold that belong together" />
      <Figure name="New wallets" value={rest(fresh?.held ?? null)} ink={tone(fresh?.held ?? null, 10, 20)} more={fresh ? wallets(fresh.wallets.length) : "-"} says="Holders that got their first SOL less than a day before they bought" />
    </dl>
  );
}

const Figure = ({ name, value, ink, more, moreInk = "text-white/65", says }: { name: string; value: string; ink: string; more?: string; moreInk?: string; says: string }) => (
  <div title={says} className="flex min-w-0 flex-col items-center bg-panel px-2 py-1 text-center">
    <dt className="max-w-full truncate text-[12px] leading-none text-white/65">{name}</dt>
    <dd className={`mt-0.5 text-[13.5px] font-semibold leading-tight tabular-nums ${ink}`}>{value}</dd>
    {more !== undefined && <dd className={`mt-0.5 w-full truncate text-[12px] leading-none tabular-nums ${more === "-" ? "text-white/40" : moreInk}`}>{more}</dd>}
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
