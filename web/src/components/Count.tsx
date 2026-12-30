"use client";

import { motion } from "motion/react";
import { useMemo, useState } from "react";
import { capColour } from "@/lib/clients";
import { useFeed } from "@/lib/feed";
import { count } from "@/lib/format";
import { Blood } from "./Glass";

/** Lets a name wider than its tube, such as Frankendancer, break where its two words meet. */
const SPLIT = "\u00addancer";

export function Count() {
  const { live, nodes } = useFeed();
  const [chosen, setChosen] = useState<number | null>(null);
  const clients = live?.clients ?? [];
  const all = Math.max(live?.nodes ?? 0, 1);
  const open = clients.find(([id]) => id === chosen) ?? clients[0];

  const releases = useMemo(() => {
    if (!open) return [];
    const known = new Set(clients.map(([id]) => id));
    const tally = new Map<string, number>();
    for (const [, , client, version] of nodes) {
      if ((known.has(client) ? client : 65535) === open[0]) tally.set(version, (tally.get(version) ?? 0) + 1);
    }
    return [...tally].sort((a, b) => b[1] - a[1]);
  }, [nodes, open?.[0]]);
  const total = Math.max(releases.reduce((sum, [, n]) => sum + n, 0), 1);
  const listed = releases.slice(0, 6);

  return (
    <section className="card min-h-[600px] overflow-hidden p-5 sm:p-9">
      <div className="-mx-5 overflow-x-auto px-5 pt-3 [scrollbar-width:none] sm:-mx-9 sm:px-9">
        <ul className="flex min-w-max justify-between gap-x-1.5 lg:min-w-0">
          {clients.map(([id, name, n]) => {
            const share = n / all;
            const active = open?.[0] === id;
            return (
              <li key={id} className="w-[92px] shrink-0 lg:w-auto lg:min-w-[74px] lg:flex-1">
                <button type="button" onPointerEnter={() => setChosen(id)} onFocus={() => setChosen(id)} onClick={() => setChosen(id)} aria-pressed={active} className="block w-full text-left">
                  <Tube cap={capColour(id)} share={share} active={active} />
                  <span className="figures mt-5 block text-[26px]">{count(n)}</span>
                  <span className={`mt-1 block text-[17px] leading-tight transition-colors ${active ? "text-white" : "text-white/65"}`}>{name.replace("dancer", SPLIT)}</span>
                </button>
              </li>
            );
          })}
        </ul>
      </div>

      {open && (
        <div className="mt-10 border-t border-white/10 pt-8">
          <p className="text-[18px]">
            Releases of {open[1]} <span className="text-white/60">by number of nodes</span>
          </p>
          <div className="mt-5 flex h-12 gap-px overflow-hidden rounded-[8px] bg-white/10">
            {releases.map(([version, n], i) => (
              <motion.div
                key={version}
                layout
                transition={{ duration: 0.45, ease: [0.16, 1, 0.3, 1] }}
                className="h-full min-w-px"
                style={{ width: `${(n / total) * 100}%`, background: capColour(open[0]), opacity: Math.max(1 - i * 0.17, 0.16) }}
              />
            ))}
          </div>
          <ul className="mt-5 flex flex-wrap gap-x-10 gap-y-3 text-[17px]">
            {listed.map(([version, n], i) => (
              <li key={version} className="flex items-center gap-3">
                <span className="size-3.5" style={{ background: capColour(open[0]), opacity: Math.max(1 - i * 0.17, 0.16) }} />
                {version} <span className="tabular-nums text-white/60">{count(n)}</span>
              </li>
            ))}
            {releases.length > listed.length && <li className="text-white/60">and {releases.length - listed.length} more</li>}
          </ul>
        </div>
      )}
    </section>
  );
}

/** A blood tube, straight on: its cap, glass, and blood up to `share` of its height. */
function Tube({ cap, share, active }: { cap: string; share: number; active: boolean }) {
  return (
    <span className={`relative block transition-transform duration-300 ease-out ${active ? "-translate-y-2" : ""}`} aria-hidden>
      <span className="relative z-10 mx-auto block h-9 w-[72px]" style={{ background: `linear-gradient(rgba(255,255,255,.4) 4px, transparent 4px 24px, rgba(0,0,0,.32) 24px), linear-gradient(90deg, rgba(255,255,255,.28) 4px, transparent 4px 64px, rgba(0,0,0,.22) 64px), ${cap}` }} />
      <span className={`vial relative mx-auto block h-[260px] w-14 transition-colors ${active ? "bg-[#ffdac8]" : "bg-[#8a6d66]"}`}>
        <span className="vial absolute inset-x-1 bottom-1 top-0 block overflow-hidden bg-[#12050a]">
          <Blood share={Math.max(share, 0.012)} from={0} seconds={1.8} />
          <span className="absolute left-1 top-2 block h-[46%] w-1 bg-white/20" />
        </span>
      </span>
    </span>
  );
}
