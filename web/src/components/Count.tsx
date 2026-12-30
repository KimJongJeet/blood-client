"use client";

import { motion } from "motion/react";
import { useEffect, useMemo, useRef, useState } from "react";
import { capColour } from "@/lib/clients";
import { useFeed } from "@/lib/feed";
import { count } from "@/lib/format";
import { Sill } from "@/lib/sill";
import { Panorama } from "./Panorama";

/** Lets a name wider than its tube, such as Frankendancer, break where its two words meet. */
const SPLIT = "\u00addancer";
/** What the node says for a client it does not know. */
const OTHER = 65535;

/** What the nodes run: a tube for every client, and the releases of the one that is pulled out. */
export function Count() {
  const { live, nodes } = useFeed();
  const [chosen, setChosen] = useState<number | null>(null);
  const sill = useRef<Sill>(null);
  sill.current ??= new Sill();
  const clients = live?.clients ?? [];
  const at = Math.max(clients.findIndex(([id]) => id === chosen), 0);
  const open = clients.at(at);

  /** The client of every node, by its number in the list. */
  const runs = useMemo(() => {
    const known = new Set(clients.map(([id]) => id));
    return new Map(nodes.map(([id, , client]) => [id, known.has(client) ? client : OTHER]));
  }, [nodes, clients.length]);
  useEffect(() => {
    if (!live) return;
    const [scene, now] = [sill.current!, performance.now() / 1000];
    scene.set(live.clients.map(([id, , n]) => [id, n]));
    live.beats.forEach(([node], i) => scene.drop(runs.get(node) ?? OTHER, now + (i + Math.random()) / live.beats.length));
  }, [live]);
  sill.current.chosen = at;

  const releases = useMemo(() => {
    const tally = new Map<string, number>();
    for (const [id, , , version] of nodes) if (runs.get(id) === open?.[0]) tally.set(version, (tally.get(version) ?? 0) + 1);
    return [...tally].sort((a, b) => b[1] - a[1]);
  }, [nodes, runs, open?.[0]]);
  const total = Math.max(releases.reduce((sum, [, n]) => sum + n, 0), 1);
  const listed = releases.slice(0, 6);

  return (
    <>
      <div
        className="relative"
        onPointerMove={({ currentTarget, clientX, clientY }) => {
          const { left, top, width } = currentTarget.getBoundingClientRect();
          const size = width / sill.current!.across;
          const found = sill.current!.at((clientX - left) / size, (clientY - top) / size);
          if (found >= 0) setChosen(clients[found][0]);
        }}
      >
        <Panorama title="Blood count" lead="What Solana's nodes run, drop by drop." show={sill.current} high="lg:min-h-[712px]" />
        <ul className="absolute inset-x-[52px] bottom-0 grid max-lg:hidden" style={{ gridTemplateColumns: `repeat(${clients.length || 1}, minmax(0, 1fr))` }}>
          {clients.map(([id, name, n], i) => (
            <li key={id}>
              <button type="button" onFocus={() => setChosen(id)} onClick={() => setChosen(id)} aria-pressed={i === at} className="flex h-[100px] w-full flex-col items-center">
                <span className="figures block text-[24px] xl:text-[26px]">{count(n)}</span>
                <span className={`mt-1 block text-[15px] leading-[1.15] transition-colors xl:text-[16px] ${i === at ? "text-white" : "text-white/70"}`}>{name.replace("dancer", SPLIT)}</span>
              </button>
            </li>
          ))}
        </ul>
      </div>

      <section className="card mt-5 flex flex-col p-5 sm:p-9">
        <ul className="order-last mt-7 grid gap-x-8 border-t border-white/10 sm:grid-cols-2 lg:hidden">
          {clients.map(([id, name, n], i) => (
            <li key={id}>
              <button type="button" onClick={() => setChosen(id)} aria-pressed={i === at} className={`flex h-12 w-full items-center gap-3 border-b border-white/10 text-left text-[17px] ${i === at ? "text-white" : "text-white/70"}`}>
                <span className="size-3.5 shrink-0" style={{ background: capColour(id) }} /> {name} <span className="ml-auto font-semibold tabular-nums text-white">{count(n)}</span>
              </button>
            </li>
          ))}
        </ul>
        <h2 className="min-h-[32px] font-display text-[28px] leading-[1.13]">{open ? `Releases of ${open[1]}` : "…"}</h2>
        <div className="mt-5 flex h-12 gap-px overflow-hidden rounded-[8px] bg-white/10">
          {open && releases.map(([version, n], i) => (
            <motion.div
              key={version}
              layout
              transition={{ duration: 0.45, ease: [0.16, 1, 0.3, 1] }}
              className="h-full min-w-px"
              style={{ width: `${(n / total) * 100}%`, background: capColour(open[0]), opacity: Math.max(1 - i * 0.17, 0.16) }}
            />
          ))}
        </div>
        <ul className="mt-5 flex min-h-[26px] flex-wrap gap-x-10 gap-y-3 text-[17px]">
          {open && listed.map(([version, n], i) => (
            <li key={version} className="flex items-center gap-3">
              <span className="size-3.5" style={{ background: capColour(open[0]), opacity: Math.max(1 - i * 0.17, 0.16) }} />
              {version} <span className="tabular-nums text-white/60">{count(n)}</span>
            </li>
          ))}
          {releases.length > listed.length && <li className="text-white/60">and {releases.length - listed.length} more</li>}
        </ul>
      </section>
    </>
  );
}
