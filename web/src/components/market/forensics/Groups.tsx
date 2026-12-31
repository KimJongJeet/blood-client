"use client";

import { ArrowUpRight, CaretDown } from "@phosphor-icons/react";
import { useEffect, useRef, useState } from "react";
import { elsewhere } from "@/lib/block";
import { short } from "@/lib/format";
import type { Group, Picture } from "@/lib/forensics/judge";
import type { Aim } from "@/lib/forensics/paint";
import { didSays, how, isGone, linkSays, nameOf, part, sums, tells, wallets, when } from "@/lib/forensics/words";
import { Tag } from "./Says";

// The groups in words, the largest first: what they bought, what is left of it, what it brought them, who they are, and the
// transactions that prove it.

type Shared = { picture: Picture; symbol: string; pinned: Aim; onPin: (aim: Aim) => void };

/** So many are shown before somebody asks for the rest. */
const FIRST = 12;

export function Groups({ open, onOpen, ...shared }: Shared & { open: string | null; onOpen: (group: string | null) => void }) {
  const { groups } = shared.picture;
  const [all, setAll] = useState(false);
  const cut = !all && groups.length > FIRST + 1 && !groups.slice(FIRST).some(({ id }) => id === open);
  return (
    <ul className="divide-y divide-white/10">
      {(cut ? groups.slice(0, FIRST) : groups).map((group) => (
        <Row key={group.id} group={group} open={open === group.id} onOpen={() => onOpen(open === group.id ? null : group.id)} {...shared} />
      ))}
      {cut && (
        <li>
          <button type="button" onClick={() => setAll(true)} className="w-full px-3 py-2.5 text-left text-[13px] font-semibold text-white/65 transition-colors hover:bg-white/[0.05] hover:text-white">
            {groups.length - FIRST} smaller groups
          </button>
        </li>
      )}
    </ul>
  );
}

function Row({ group, open, onOpen, ...shared }: Shared & { group: Group; open: boolean; onOpen: () => void }) {
  const here = useRef<HTMLLIElement>(null);
  useEffect(() => {
    if (open) here.current?.scrollIntoView({ block: "nearest" });
  }, [open]);
  return (
    <li ref={here} className={open ? "bg-white/[0.03]" : ""}>
      <button type="button" onClick={onOpen} title={tells(group)} aria-expanded={open} className="grid w-full grid-cols-[auto_1fr_auto_auto] gap-x-2 px-3 py-2 text-left transition-colors hover:bg-white/[0.05]">
        <Tag group={group} className="mt-px" />
        <span className="min-w-0 truncate text-[14px] font-semibold leading-5 text-white">
          {group.maker ? <><span className="text-accent">Creator</span> + {wallets(group.wallets.length - 1)}</> : wallets(group.wallets.length)}
        </span>
        <span className="text-right text-[14px] font-semibold leading-5 tabular-nums text-white">{isGone(group.held) ? "sold all" : `holds ${part(group.held)}`}</span>
        <CaretDown size={12} weight="bold" className={`mt-1 text-white/45 transition-transform ${open ? "rotate-180" : ""}`} />
        <span className="col-span-3 col-start-2 text-pretty text-[13px] leading-[18px] tabular-nums text-white/65">{how(group)}</span>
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
      {(paid !== null || group.got !== null) && (
        <dl className="mb-1 grid grid-cols-3 gap-2 border-y border-white/10 py-2">
          <Figure name="Paid" value={sums(paid, symbol)} />
          <Figure name="Sold for" value={group.got === null ? "-" : `${sums(group.got, symbol)}${group.part && group.got ? "+" : ""}`} />
          <Figure name={gain !== null && gain < 0 ? "Loss" : "Gain"} value={gain === null ? "-" : sums(Math.abs(gain), symbol)} ink={gain === null ? "" : gain >= 0 ? "text-up" : "text-down"} />
        </dl>
      )}
      <ul>
        {group.wallets.slice(0, 40).map((wallet) => {
          const one = picture.bubbles.find(({ address }) => address === wallet);
          const hot = pinned !== null && "id" in pinned && pinned.id === wallet;
          return (
            <li key={wallet}>
              <button type="button" onClick={() => onPin(hot ? null : { id: wallet })} aria-pressed={hot} className={`-mx-1.5 grid w-[calc(100%+12px)] grid-cols-[1fr_auto] gap-x-2 rounded-[7px] px-1.5 py-1 text-left transition-colors ${hot ? "bg-white/10" : "hover:bg-white/[0.06]"}`}>
                <span className="font-mono text-white/90">
                  {short(wallet, 4)}
                  {one?.maker && <span className="ml-2 font-sans font-semibold text-accent">Creator</span>}
                </span>
                <span className="text-right font-semibold tabular-nums text-white">{one?.held == null ? "-" : isGone(one.held) ? "sold all" : `holds ${part(one.held)}`}</span>
                <span className="col-span-2 text-pretty text-white/60">{didSays(wallet, picture, symbol)}</span>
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
              {group.payers.length > 1 && n > 1 && ` (${n} of them)`}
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
