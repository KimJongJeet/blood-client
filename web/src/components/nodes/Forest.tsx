"use client";

import { MagnifyingGlass } from "@phosphor-icons/react";
import { type RefObject, useEffect, useRef, useState } from "react";
import { elsewhere } from "@/lib/block";
import { clientName } from "@/lib/clients";
import { Eyes } from "@/lib/eyes";
import { useFeed } from "@/lib/feed";
import type { NodeRow } from "@/lib/feed-types";
import { short } from "@/lib/format";
import { Note } from "../Note";
import { Panorama } from "../Panorama";

/** All nodes as eyes in a forest, and the field to look for one of them. `found` are those that fit what stands in it. */
export function Forest({ query, onQuery, found, field }: { query: string; onQuery: (query: string) => void; found: NodeRow[] | null; field: RefObject<HTMLInputElement | null> }) {
  const { live, nodes } = useFeed();
  const eyes = useRef<Eyes>(null);
  eyes.current ??= new Eyes();
  const [on, setOn] = useState<ReturnType<Eyes["at"]>>(null);

  useEffect(() => eyes.current!.know(nodes), [nodes]);
  useEffect(() => {
    if (live) eyes.current!.hear(live.beats.map(([id]) => id), performance.now() / 1000);
    // Whoever typed before the nodes were here gets the note as soon as they are.
    setOn((on) => on ?? eyes.current!.only());
  }, [live]);
  const ids = found?.map(([id]) => id).join() ?? null;
  useEffect(() => {
    eyes.current!.seek(ids === null ? null : ids.split(",").filter(Boolean).map(Number));
    setOn(eyes.current!.only());
  }, [ids]);

  const find = ({ currentTarget, clientX, clientY }: React.MouseEvent<HTMLElement>) => {
    const { left, top, width } = currentTarget.getBoundingClientRect();
    const size = width / eyes.current!.across;
    return eyes.current!.at((clientX - left) / size, (clientY - top) / size);
  };
  const wide = eyes.current.across || 1;
  return (
    <div
      className={`@container relative ${on ? "cursor-pointer" : ""}`}
      onPointerMove={(event) => setOn(find(event))}
      onPointerLeave={() => setOn(eyes.current!.only())}
      onClick={(event) => {
        if ((event.target as HTMLElement).closest("form")) return;
        // With a finger the first touch shows whose eyes they are, and the second one opens its page.
        const next = find(event);
        if (next && next.row[0] === on?.row[0]) open(elsewhere("address", next.row[1]), "_blank", "noopener");
        setOn(next);
      }}
    >
      <Panorama title="Nodes" lead="Every pair of eyes is a node that answers." show={eyes.current} high="lg:min-h-[640px]">
        <form onSubmit={(event) => { event.preventDefault(); field.current?.blur(); }} className="flex h-14 w-full items-center gap-3 rounded-[14px] border border-white/20 bg-black/70 px-4 transition-colors focus-within:border-white/60 sm:w-[24rem]">
          <MagnifyingGlass size={22} className="shrink-0 text-white/60" />
          <input ref={field} id="find" value={query} onChange={(event) => onQuery(event.target.value)} placeholder="Identity, client or release" aria-label="Find a node by identity, client or release" spellCheck={false} autoComplete="off" className="h-full min-w-0 flex-1 bg-transparent text-[17px] outline-none placeholder:text-white/50" />
        </form>
      </Panorama>
      {on && (
        <div className="pointer-events-none absolute z-10" style={{ left: `${(on.x / wide) * 100}%`, top: `calc(${on.y - 12} * 100cqw / ${wide})`, transform: `translate(${on.x > wide * 0.75 ? "-88%" : on.x < wide * 0.25 ? "-12%" : "-50%"}, -100%)` }}>
          <Note title={short(on.row[1])}>
            <p className="text-white/80">{clientName(on.row[2])} {on.row[3]}</p>
            <p className="font-semibold text-accent">{on.row[4] ? `${on.row[4]} ms away` : "No answer"}</p>
          </Note>
        </div>
      )}
    </div>
  );
}
