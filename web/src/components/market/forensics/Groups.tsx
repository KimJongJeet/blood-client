"use client";

import { ArrowUpRight, CaretDown } from "@phosphor-icons/react";
import { useEffect, useRef } from "react";
import { elsewhere } from "@/lib/block";
import { short } from "@/lib/format";
import type { Group, Picture } from "@/lib/forensics/judge";
import type { Aim } from "@/lib/forensics/paint";
import { isGone, linkSays, nameOf, part, soldSays, sums, wallets, when, why } from "@/lib/forensics/words";
import { Tag } from "./Says";

// The groups in words, the largest first: what they bought, what is left of it, what it brought them, who they are, and the
// transactions that prove it.

type Shared = { picture: Picture; symbol: string; pinned: Aim; onPin: (aim: Aim) => void };

export function Groups({ open, onOpen, ...shared }: Shared & { open: string | null; onOpen: (group: string | null) => void }) {
  return (
    <ul className="divide-y divide-white/10">
      {shared.picture.groups.map((group) => (
        <Row key={group.id} group={group} open={open === group.id} onOpen={() => onOpen(open === group.id ? null : group.id)} {...shared} />
      ))}
    </ul>
  );
}

function Row({ group, open, onOpen, ...shared }: Shared & { group: Group; open: boolean; onOpen: () => void }) {
  const here = useRef<HTMLLIElement>(null);
  useEffect(() => {
    if (open) here.current?.scrollIntoView({ block: "nearest" });
  }, [open]);
  const bought = group.bought || group.took;
  return (
    <li ref={here} className={open ? "bg-white/[0.03]" : ""}>
      <button type="button" onClick={onOpen} aria-expanded={open} className="flex w-full items-start gap-2.5 px-3 py-2 text-left transition-colors hover:bg-white/[0.05]">
        <Tag group={group} className="mt-px" />
        <span className="min-w-0 flex-1">
          <span className="block text-[14px] font-semibold leading-5 text-white">
            {wallets(group.wallets.length)}
            {group.maker && <span className="text-accent"> with the creator</span>}
          </span>
          <span className="block text-pretty text-[13px] leading-[18px] text-white/65">{why(group)}</span>
        </span>
        <span className="shrink-0 text-right tabular-nums">
          <span className="block text-[14px] font-semibold leading-5 text-white">{isGone(group.held) ? "sold all" : `holds ${part(group.held)}`}</span>
          {bought > 0 && <span className="block text-[13px] leading-[18px] text-white/65">bought {part(bought)}</span>}
        </span>
        <CaretDown size={12} weight="bold" className={`mt-1 shrink-0 text-white/45 transition-transform ${open ? "rotate-180" : ""}`} />
      </button>
      {open && <Inside group={group} {...shared} />}
    </li>
  );
}

function Inside({ group, picture, symbol, pinned, onPin }: Shared & { group: Group }) {
  const paid = group.paid || group.tookFor || null;
  const gain = paid !== null && group.got !== null && !group.part ? group.got - paid : null;
  return (
    <div className="px-3 pb-3 text-[13px] leading-[18px]">
      <dl className="grid grid-cols-3 gap-2 border-y border-white/10 py-2">
        <Figure name="Paid" value={sums(paid, symbol)} />
        <Figure name="Sold for" value={group.got === null ? "-" : `${sums(group.got, symbol)}${group.part && group.got ? "+" : ""}`} />
        <Figure name={gain !== null && gain < 0 ? "Loss" : "Gain"} value={gain === null ? "-" : sums(Math.abs(gain), symbol)} ink={gain === null ? "" : gain >= 0 ? "text-up" : "text-down"} />
      </dl>
      <ul className="mt-1">
        {group.wallets.slice(0, 40).map((wallet) => {
          const one = picture.bubbles.find(({ address }) => address === wallet);
          const hot = pinned !== null && "id" in pinned && pinned.id === wallet;
          const sold = soldSays(wallet, picture, symbol);
          return (
            <li key={wallet}>
              <button type="button" onClick={() => onPin(hot ? null : { id: wallet })} aria-pressed={hot} className={`-mx-1.5 grid w-[calc(100%+12px)] grid-cols-[1fr_auto] gap-x-2 rounded-[7px] px-1.5 py-1 text-left transition-colors ${hot ? "bg-white/10" : "hover:bg-white/[0.06]"}`}>
                <span className="font-mono text-white/90">
                  {short(wallet, 4)}
                  {one?.maker && <span className="ml-2 font-sans font-semibold text-accent">Creator</span>}
                </span>
                <span className="text-right font-semibold tabular-nums text-white">{one?.held == null ? "-" : isGone(one.held) ? "sold all" : `holds ${part(one.held)}`}</span>
                <span className="col-span-2 text-pretty text-white/60">
                  {one?.bought ? `Bought ${part(one.bought)} for ${sums(one.paid, symbol)}` : "Bought nothing itself"}
                  {sold && `, ${sold}`}.
                </span>
              </button>
            </li>
          );
        })}
      </ul>
      {group.wallets.length > 40 && <p className="text-white/55">and {group.wallets.length - 40} more</p>}
      {group.payers.length > 0 && (
        <p className="mt-2 text-pretty border-t border-white/10 pt-2 text-white/65">
          {group.payers.length === 1 && group.payers[0].wallets === group.wallets.length ? "All of them got their first SOL from " : "Their first SOL came from "}
          {group.payers.slice(0, 4).map(({ address, name, wallets: n }, i) => (
            <span key={address}>
              {i > 0 && ", "}
              <a href={elsewhere("address", address)} target="_blank" rel="noreferrer" className={`text-white underline decoration-white/30 underline-offset-2 hover:decoration-white ${name ? "" : "font-mono"}`}>{nameOf(address)}</a>
              {group.payers.length > 1 && ` (${n})`}
            </span>
          ))}
          .
        </p>
      )}
      {group.proofs.length > 0 && (
        <ul className="mt-2 border-t border-white/10 pt-1.5">
          {group.proofs.slice(0, 12).map((proof) => {
            const link = picture.links.find(({ signature }) => signature === proof.signature);
            const time = when(proof.at, picture.launch);
            return (
              <li key={proof.signature}>
                <a href={elsewhere("tx", proof.signature)} target="_blank" rel="noreferrer" className="group/tx -mx-1.5 block rounded-[7px] px-1.5 py-1 text-white/80 transition-colors hover:bg-white/[0.06] hover:text-white">
                  <span className="flex items-center gap-1 font-mono text-accent group-hover/tx:text-white">
                    {short(proof.signature, 8)}
                    <ArrowUpRight size={13} weight="bold" className="shrink-0" />
                  </span>
                  <span className="block text-pretty">
                    {proof.tie === "tx" || proof.tie === "bundle" || !link ? `${wallets(proof.wallets.length)} bought ${part(proof.coins)} for ${sums(proof.paid, symbol)} in this transaction${time ? `, ${time}` : ""}.` : linkSays(link, picture, symbol)}
                  </span>
                </a>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

const Figure = ({ name, value, ink = "" }: { name: string; value: string; ink?: string }) => (
  <div className="min-w-0">
    <dt className="text-white/60">{name}</dt>
    <dd className={`truncate font-semibold tabular-nums ${ink || "text-white"}`}>{value}</dd>
  </div>
);
