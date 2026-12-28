"use client";

import { ArrowUpRight, CheckCircle, WarningCircle } from "@phosphor-icons/react";
import type { Market } from "@/lib/market";
import { percent } from "@/lib/money";
import { type SafetyRisk, useChecked } from "@/lib/more";

/** Below this somebody may take a good part of the liquidity away. Percent. */
const LOCKED = 80;

/** Filters out risks already represented by a dedicated on-chain check row above. */
function isCoveredRisk(
  risk: SafetyRisk,
  covered: { liquidity: boolean; permanentDelegate: boolean; transferHook: boolean; transferFee: boolean },
): boolean {
  const name = risk.name;
  if (/\bmint(?:able|\s+authority)\b|\bcan\s+(?:mint|make\s+more)\b/i.test(name)) return true;
  if (/\bfreez(?:able|e\s+authority)\b|\bcan\s+freeze\b/i.test(name)) return true;
  if (
    covered.liquidity &&
    (/\b(?:lp|liquidity)\b.*\b(?:unlock|not\s+lock|lock(?:ed)?\b|burn)/i.test(name) ||
      /\b(?:unlock(?:ed)?|unburned)\b.*\b(?:lp|liquidity)\b/i.test(name) ||
      /\blp\s+(?:lock|burn)/i.test(name))
  ) {
    return true;
  }
  if (covered.permanentDelegate && /\bpermanent\s+delegate\b/i.test(name)) return true;
  if (covered.transferHook && /\btransfer\s+hook\b/i.test(name)) return true;
  if (covered.transferFee && /\btransfer\s+fee\b/i.test(name)) return true;
  return false;
}

/** What could go wrong with the coin, and what cannot. */
export function Safety({ mint, market }: { mint: string; market: Market | null }) {
  const checked = useChecked(mint);
  const score = checked?.score ?? null;
  const locked = checked?.locked ?? null;
  const lockKind = checked?.lockKind ?? null;
  const mintable = checked?.mintable ?? market?.mintable ?? null;
  const freezable = checked?.freezable ?? market?.freezable ?? null;
  const curve = (market?.launchpad != null && market.bonded === null && market.curve !== null) || lockKind === "curve";
  const liquidityGood = curve || (locked === null ? null : locked >= LOCKED);
  const liquidityLabel = curve
    ? "The curve holds the liquidity"
    : lockKind === "burned" && locked !== null && locked >= LOCKED
      ? `${percent(locked, false)} of the liquidity is burned`
      : locked !== null && locked >= LOCKED
        ? `${percent(locked, false)} of the liquidity is locked`
        : locked !== null && locked > 0
          ? `Only ${percent(locked, false)} of the liquidity is locked`
          : locked === 0
            ? "The liquidity is not locked"
            : "Locked liquidity";

  const permanentDelegate = checked?.permanentDelegate === true;
  const transferHook = checked?.transferHook === true;
  const transferFeePct = checked?.transferFeePct != null && checked.transferFeePct > 0 ? checked.transferFeePct : null;
  const extraRisks = (checked?.risks ?? []).filter(
    (risk, index, all) =>
      all.findIndex((other) => other.name.toLowerCase() === risk.name.toLowerCase()) === index &&
      !isCoveredRisk(risk, {
        liquidity: curve || locked !== null,
        permanentDelegate,
        transferHook,
        transferFee: transferFeePct !== null,
      }),
  );
  const mutableInRisks = extraRisks.some((risk) =>
    /\bmutable\b|\bmetadata\b.*\b(?:updat|chang|edit)|\b(?:updat|chang|edit)\w*\b.*\bmetadata\b/i.test(risk.name),
  );

  return (
    <section aria-label="Safety checks" className="card overflow-hidden">
      <header className="flex items-center justify-between gap-4 border-b border-white/10 py-2.5 pl-4 pr-2">
        <h2 className="text-[16px] font-semibold">Safety checks</h2>
        <a href={`https://explorer.solana.com/address/${mint}`} target="_blank" rel="noreferrer nofollow" className="flex h-8 items-center gap-1.5 rounded-[9px] px-2 text-[14px] text-white/65 transition-colors hover:bg-white/10 hover:text-white">
          On-chain <ArrowUpRight size={14} weight="bold" />
        </a>
      </header>
      <ul className="px-4 py-2 text-[15px]">
        {market?.copies && market.copies !== mint && <Check good={false}>It seems to pretend to be another coin</Check>}
        <Check good={mintable === null ? null : !mintable}>{mintable ? "Its owner can make more coins" : "Nobody can make more coins"}</Check>
        <Check good={freezable === null ? null : !freezable}>{freezable ? "Its owner can freeze wallets" : "Nobody can freeze a wallet"}</Check>
        <Check good={liquidityGood}>{liquidityLabel}</Check>
        {permanentDelegate && (
          <Check good={false} says="A permanent delegate can transfer or burn tokens from any holder wallet">
            Permanent delegate active
          </Check>
        )}
        {transferHook && (
          <Check good={false} says="A custom program runs on every transfer and can restrict or block trading">
            Transfer hook program active
          </Check>
        )}
        {transferFeePct !== null && (
          <Check good={false} says="A Token-2022 transfer fee is taken on every buy, sell, or transfer">
            {`${percent(transferFeePct, false)} transfer fee on every move`}
          </Check>
        )}
        {checked?.mutable === false && (
          <Check good={true} says="Update authority is revoked so token metadata cannot be changed">
            Metadata is immutable
          </Check>
        )}
        {checked?.mutable === true && !mutableInRisks && (
          <Check good={false} says="Update authority can still change token name, symbol, or image">
            Metadata is mutable
          </Check>
        )}
        {extraRisks.map(({ name, says }) => <Check key={name} good={false} says={says}>{name}</Check>)}
        {!extraRisks.length && <Check good={checked ? true : null}>{checked ? "No other risk found" : "Other risks"}</Check>}
      </ul>
      <div className="flex items-center gap-3 border-t border-white/10 px-4 py-3 text-[14px] text-white/60">
        <span className="shrink-0">Risk</span>
        {/* Ten steps from nothing to fear to all of it. */}
        <span aria-hidden className="flex h-[8px] flex-1 gap-[3px]">
          {Array.from({ length: 10 }, (_, i) => <span key={i} className={`flex-1 ${score !== null && score > i * 10 ? (score > 60 ? "bg-down" : score > 30 ? "bg-accent" : "bg-up") : "bg-white/10"}`} />)}
        </span>
        <span className="shrink-0 text-[15px] font-semibold tabular-nums text-white">{score === null ? <span className="font-normal text-white/40">-</span> : <>{Math.round(score)} <span className="font-normal text-white/60">of 100</span></>}</span>
      </div>
    </section>
  );
}

/** One of them: fine, not fine, or not known yet. */
function Check({ good, says, children }: { good: boolean | null; says?: string; children: React.ReactNode }) {
  return (
    <li title={says || undefined} className={`flex min-h-9 items-center gap-2.5 ${good === null ? "text-white/40" : ""}`}>
      {good === null ? <span aria-hidden className="size-[20px] shrink-0 rounded-full border-2 border-white/15" /> : good ? <CheckCircle size={20} weight="fill" aria-label="Fine" className="shrink-0 text-up" /> : <WarningCircle size={20} weight="fill" aria-label="Careful" className="shrink-0 text-accent" />}
      <span className="leading-snug">{children}</span>
    </li>
  );
}
