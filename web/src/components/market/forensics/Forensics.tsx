"use client";

import { ArrowsInSimple, ArrowsOutSimple, ClockCounterClockwise, Graph, MagnifyingGlass, X } from "@phosphor-icons/react";
import { useEffect, useMemo, useState } from "react";
import type { Picture } from "@/lib/forensics/judge";
import { type Aim, groupAt } from "@/lib/forensics/paint";
import { momentAt, pastOf, sharesAt } from "@/lib/forensics/time";
import { usePicture } from "@/lib/forensics/use";
import { verdict } from "@/lib/forensics/words";
import { Groups } from "./Groups";
import { Key } from "./Key";
import { BubbleMap } from "./Map";
import { Places } from "./Places";
import { Replay } from "./Replay";
import { Waiting } from "./Waiting";

// Who bought a coin together, who passed it on, and what they have of it now: one sentence, the map, and the groups.

export function Forensics({ mint, pair = "SOL", focus = null, onRow }: { mint: string; pair?: string; focus?: string | null; onRow?: (wallet: string) => void }) {
  const { picture, asked, failed } = usePicture(mint);
  const [group, setGroup] = useState<string | null>(null);
  const [pinned, setPinned] = useState<Aim>(null);
  const [tied, setTied] = useState(false);
  const [full, setFull] = useState(false);
  // Where the replay stands, from the launch at 0 to now at 1, or null if nobody looks back.
  const [place, setPlace] = useState<number | null>(null);
  const past = useMemo(() => picture && pastOf(picture), [picture]);
  const shares = useMemo(() => (past && place !== null && place < 1 ? sharesAt(past, momentAt(past, place)) : null), [past, place]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: another coin, another map.
  useEffect(() => (setGroup(null), setPinned(null), setTied(false), setPlace(null)), [mint]);
  useEffect(() => {
    if (focus) setPinned({ id: focus });
  }, [focus]);
  useEffect(() => {
    if (!full) return;
    const leave = (event: KeyboardEvent) => event.key === "Escape" && setFull(false);
    const had = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    addEventListener("keydown", leave);
    return () => {
      document.body.style.overflow = had;
      removeEventListener("keydown", leave);
    };
  }, [full]);

  if (!picture)
    return (
      <div className="relative grid min-h-0 flex-1 place-items-center text-center text-[15px] text-white/75">
        {asked ? "Nobody has traded this coin yet." : <Waiting className="absolute inset-0" />}
        {failed && !asked && <p className="relative rounded-[8px] bg-panel/90 px-3 py-1.5">The holders cannot be read right now.</p>}
      </div>
    );
  const { bold, rest } = verdict(picture, pair);
  const pin = (aim: Aim) => {
    setPinned(aim);
    // The list follows the map once a group is open in it.
    if (group !== null && aim) setGroup(groupAt(picture, aim)?.id ?? null);
  };
  return (
    <div className={`flex min-h-0 flex-1 flex-col bg-panel ${full ? "fixed inset-0 z-[80]" : ""}`}>
      <div className="flex shrink-0 items-center gap-x-3 gap-y-2 border-b border-white/10 px-3 py-2 max-md:flex-wrap">
        <p className="min-w-0 flex-1 text-pretty text-[15px] leading-snug text-white/75 max-md:basis-[calc(100%-42px)]">
          <strong className="font-semibold text-white">{bold}</strong> {rest}
        </p>
        <Search picture={picture} onFind={(wallet) => pin(wallet ? { id: wallet } : null)} />
        {picture.groups.length > 0 && (
          <button type="button" onClick={() => setTied(!tied)} aria-pressed={tied} aria-label="Only groups" title={tied ? "Show everybody" : "Show only the groups"} className={`${TOOL} gap-1.5 px-2.5 max-md:order-2 ${tied ? ON : ""}`}>
            <Graph size={15} weight="bold" aria-hidden />
            <span className="max-sm:hidden">Only groups</span>
          </button>
        )}
        {past && (
          <button type="button" onClick={() => setPlace(place === null ? 0 : null)} aria-pressed={place !== null} aria-label="Replay" title={place === null ? "Watch it from the launch to now" : "Back to now"} className={`${TOOL} gap-1.5 px-2.5 max-md:order-2 ${place !== null ? ON : ""}`}>
            <ClockCounterClockwise size={15} weight="bold" aria-hidden />
            <span className="max-sm:hidden">Replay</span>
          </button>
        )}
        <button type="button" onClick={() => setFull(!full)} aria-pressed={full} aria-label={full ? "Leave full screen" : "Full screen"} title={full ? "Leave full screen" : "Full screen"} className={`${TOOL} w-[30px] justify-center max-md:order-1 max-md:self-start`}>
          {full ? <ArrowsInSimple size={15} weight="bold" /> : <ArrowsOutSimple size={15} weight="bold" />}
        </button>
      </div>
      <div className={`flex min-h-0 flex-1 max-md:flex-col ${full ? "max-md:overflow-y-auto" : ""}`}>
        <Places places={picture.places} />
        <div className={`flex min-h-0 min-w-0 flex-1 flex-col [container-type:size] max-md:flex-none ${full ? "max-md:h-[62dvh]" : "max-md:h-[360px]"}`}>
          <BubbleMap picture={picture} symbol={pair} group={group} pinned={pinned} onPin={pin} tied={tied} shares={shares} onRow={onRow} />
          {past && place !== null ? <Replay picture={picture} past={past} place={place} onPlace={setPlace} /> : <Key picture={picture} />}
        </div>
        {picture.groups.length > 0 && (
          <div className={`min-h-0 shrink-0 border-white/10 [scrollbar-width:thin] max-md:border-t md:overflow-y-auto md:border-l ${full ? "md:w-[380px]" : "md:w-[312px]"}`}>
            <Groups picture={picture} symbol={pair} open={group} pinned={pinned} onOpen={setGroup} onPin={pin} />
          </div>
        )}
      </div>
    </div>
  );
}

const TOOL = "inline-flex h-[30px] shrink-0 items-center rounded-[7px] border border-white/15 text-[13px] font-semibold text-white/75 transition-colors hover:border-white/35 hover:text-white";
const ON = "border-accent/60 bg-[#2b070c] text-white";

/** Finds a wallet on the map by any part of its address. */
function Search({ picture, onFind }: { picture: Picture; onFind: (wallet: string | null) => void }) {
  const [text, setText] = useState("");
  const look = text.trim().toLowerCase();
  const found = look.length < 2 ? null : (picture.bubbles.find(({ address }) => address.toLowerCase().startsWith(look)) ?? picture.bubbles.find(({ address }) => address.toLowerCase().includes(look)) ?? null);
  const missing = look.length >= 2 && !found;
  // biome-ignore lint/correctness/useExhaustiveDependencies: only what is typed moves the map.
  useEffect(() => {
    if (look.length >= 2) onFind(found?.address ?? null);
  }, [look]);
  return (
    <label className={`flex h-[30px] w-[148px] shrink-0 items-center gap-1.5 rounded-[7px] border px-2 text-[13px] transition-colors focus-within:border-white/45 max-md:order-2 max-md:w-0 max-md:min-w-[120px] max-md:flex-1 ${missing ? "border-down/70" : "border-white/15"}`} title={missing ? "None of these holders" : undefined}>
      <MagnifyingGlass size={14} weight="bold" aria-hidden className="shrink-0 text-white/55" />
      <input value={text} onChange={(event) => setText(event.target.value)} placeholder="Find a wallet" aria-label="Find a wallet" aria-invalid={missing} spellCheck={false} autoComplete="off" className="min-w-0 flex-1 bg-transparent text-white outline-none placeholder:text-white/50" />
      {text && (
        <button type="button" onClick={() => (setText(""), onFind(null))} aria-label="Clear" className="shrink-0 text-white/55 hover:text-white">
          <X size={13} weight="bold" />
        </button>
      )}
    </label>
  );
}
