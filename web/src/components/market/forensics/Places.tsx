"use client";

import { Drop, Fire, LockSimple, Vault } from "@phosphor-icons/react";
import { elsewhere } from "@/lib/block";
import type { Place } from "@/lib/forensics/judge";
import { MAYHEM_NAME } from "@/lib/forensics/known";
import { isGone, part } from "@/lib/forensics/words";
import { MayhemMark, resolveVenueMeta, VenueMark } from "../../icons/BrandIcons";

const SIGNS = { pool: Drop, lock: LockSimple, burn: Fire, exchange: Vault, program: Vault };
/** The sign of the market if it is one that has any. */
function Mark({ kind, name }: Pick<Place, "kind" | "name">) {
  if (kind === "pool" && resolveVenueMeta(name).id !== "solana") return <VenueMark venue={name} size={24} />;
  if (name === MAYHEM_NAME) return <MayhemMark size={24} />;
  const Sign = SIGNS[kind];
  return <Sign size={22} weight="fill" aria-hidden className="text-white/70" />;
}

/** Pools, locks and dead addresses hold coins too, but they are nobody. They stand on a shelf beside the map, those of one kind and
 *  name together. */
export function Places({ places }: { places: readonly Place[] }) {
  const shelf = new Map<string, Place & { more: number }>();
  for (const place of places) {
    const had = shelf.get(place.kind + place.name);
    shelf.set(place.kind + place.name, had ? { ...had, share: had.share + place.share, more: had.more + 1 } : { ...place, more: 0 });
  }
  const shown = [...shelf.values()].filter(({ share }) => !isGone(share)).sort((a, b) => b.share - a.share).slice(0, 6);
  if (!shown.length) return null;
  return (
    <ul className="flex shrink-0 gap-px overflow-x-auto border-white/10 bg-white/[0.02] [scrollbar-width:none] max-md:border-b md:w-[92px] md:flex-col md:overflow-y-auto md:border-r">
      {shown.map(({ address, kind, name, share, more }) => (
        <li key={kind + name} className="shrink-0">
          <a href={elsewhere("address", address)} target="_blank" rel="noreferrer" title={`${name}: ${address}${more ? ` and ${more} more` : ""}`} className="grid justify-items-center gap-1 px-2 py-2.5 text-center transition-colors hover:bg-white/[0.05] max-md:grid-flow-col max-md:items-center max-md:gap-2">
            <Mark kind={kind} name={name} />
            <span className="text-[14px] font-semibold leading-none tabular-nums text-white">{part(share)}</span>
            <span className="max-w-full text-[12px] leading-tight text-white/60">{name}</span>
          </a>
        </li>
      ))}
    </ul>
  );
}
