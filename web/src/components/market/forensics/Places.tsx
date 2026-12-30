"use client";

import { Fire, LockSimple, Vault } from "@phosphor-icons/react";
import { elsewhere } from "@/lib/block";
import type { Place } from "@/lib/forensics/judge";
import { part } from "@/lib/forensics/words";
import { VenueMark } from "../../icons/BrandIcons";

/** Pools, locks and dead addresses hold coins too, but they are nobody. They stand on a shelf beside the map. */
export function Places({ places }: { places: readonly Place[] }) {
  if (!places.length) return null;
  const shown = places.slice(0, 6);
  return (
    <ul className="flex shrink-0 gap-px overflow-x-auto border-white/10 bg-white/[0.02] [scrollbar-width:none] max-md:border-b md:w-[92px] md:flex-col md:overflow-y-auto md:border-r">
      {shown.map(({ address, kind, name, share }) => (
        <li key={address} className="shrink-0">
          <a href={elsewhere("address", address)} target="_blank" rel="noreferrer" title={`${name}: ${address}`} className="grid justify-items-center gap-1 px-2 py-2.5 text-center transition-colors hover:bg-white/[0.05] max-md:grid-flow-col max-md:items-center max-md:gap-2">
            {kind === "pool" ? <VenueMark venue={name} size={24} /> : kind === "lock" ? <LockSimple size={22} weight="fill" className="text-white/70" /> : kind === "burn" ? <Fire size={22} weight="fill" className="text-white/70" /> : <Vault size={22} weight="fill" className="text-white/70" />}
            <span className="text-[14px] font-semibold leading-none tabular-nums text-white">{part(share)}</span>
            <span className="max-w-full text-[12px] leading-tight text-white/60">{name}</span>
          </a>
        </li>
      ))}
    </ul>
  );
}
