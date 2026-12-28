"use client";

import { memo, useEffect, useRef, useState } from "react";
import { elsewhere } from "@/lib/block";
import { count, short } from "@/lib/format";
import { SIGNERS_MOST } from "@/lib/launch";
import { age } from "@/lib/money";
import { type Entry, type Tape as Known, useNodeTape } from "@/lib/tape";
import { CreatorMark, Look, useNow } from "./parts";

const COLUMNS = "grid items-center gap-x-3 px-4 grid-cols-[46px_58px_minmax(0,1fr)_34px] sm:grid-cols-[112px_52px_64px_minmax(0,1fr)_34px] md:grid-cols-[124px_60px_84px_minmax(0,1fr)_minmax(0,1.3fr)_34px]";
const BLANK = Array.from({ length: 12 }, (_, i) => i);

const KINDS: Record<Entry["kind"], { name: string; tone: string; light: string; says: string }> = {
  buy: { name: "Buy", tone: "text-up", light: "rgb(70 201 136 / 0.3)", says: "Asks pump.fun for a buy" },
  sell: { name: "Sell", tone: "text-down", light: "rgb(240 69 79 / 0.3)", says: "Asks pump.fun for a sell" },
  create: { name: "Create", tone: "text-bone", light: "rgb(255 255 255 / 0.2)", says: "Asks pump.fun to make the coin" },
  other: { name: "Other", tone: "text-white/55", light: "rgb(255 255 255 / 0.14)", says: "Names the coin without asking pump.fun itself, for example through a trading bot" },
};

/** Every transaction that names the coin, read out of the blocks by our own node. */
export function Tape({ mint }: { mint: string }) {
  const tape = useNodeTape(mint);
  if (tape === null) return <p className="px-4 py-14 text-center text-[16px] text-white/65">Our node follows the newest coins on pump.fun, and this one is not among them.</p>;
  return (
    <>
      <div className="min-h-[74px] px-4 pb-4 pt-3 text-[15px] leading-relaxed text-white/65">{tape && <Story tape={tape} />}</div>
      <Table tape={tape} />
    </>
  );
}

/** How the coin began, and what came of it since. */
function Story({ tape: { slot, late, named, signers } }: { tape: Known }) {
  return (
    <>
      <p className="text-[16px] text-bone">
        Made in block <a href={elsewhere("block", slot)} target="_blank" rel="noreferrer" className="font-semibold tabular-nums underline decoration-white/30 underline-offset-4 transition-colors hover:decoration-white">{count(slot)}</a>. Our node, written in Blood, had read it <span className="font-semibold tabular-nums">{(late / 1000).toFixed(2)} s</span> later.
      </p>
      <p className="tabular-nums">
        {named > 0 && `${count(named)} ${named === 1 ? "transaction has" : "transactions have"} named it since, signed by ${signers >= SIGNERS_MOST ? `${count(SIGNERS_MOST)} wallets or more` : `${count(signers)} ${signers === 1 ? "wallet" : "wallets"}`}. `}
        The list has the last ones as they were sent, whether they went through or not.
      </p>
    </>
  );
}

/** The list holds still under the mouse. */
function Table({ tape }: { tape: Known | undefined }) {
  useNow();
  const [over, setOver] = useState(false);
  const shown = useRef<Entry[] | null>(null);
  const seen = useRef<Set<string> | null>(null);
  if (tape && (!over || !shown.current)) shown.current = tape.entries;
  const rows = shown.current;
  const ahead = over && tape && rows ? tape.entries.findIndex(({ signature }) => signature === rows[0]?.signature) : 0;
  const waiting = ahead < 0 ? `${tape?.entries.length}+` : ahead;

  useEffect(() => {
    if (rows) seen.current = new Set(rows.map(({ signature }) => signature));
  }, [rows]);

  return (
    <div onPointerEnter={(event) => setOver(event.pointerType === "mouse")} onPointerLeave={() => setOver(false)}>
      <div className={`${COLUMNS} sticky top-0 z-10 h-10 border-y border-white/10 bg-[#161618] text-[14px] text-white/60`}>
        <span className="max-sm:hidden">Block</span>
        <span>Age</span>
        <span>Kind</span>
        <span>Wallet {!!waiting && <span className="ml-3 font-semibold tabular-nums text-accent">{waiting} new</span>}</span>
        <span className="max-md:hidden">Signature</span>
        <span />
      </div>
      <ul>
        {rows && tape
          ? rows.map((entry) => <Row key={entry.signature} entry={entry} age={age((performance.now() + tape.clock - entry.at) / 1000)} fresh={seen.current ? !seen.current.has(entry.signature) : false} creator={entry.signer === tape.maker} />)
          : BLANK.map((i) => (
              <li key={i} className={`${COLUMNS} h-10 border-b border-white/[0.06] text-[15px] text-white/25`}>
                <span className="max-sm:hidden">-</span><span>-</span><span>-</span><span>-</span><span className="max-md:hidden">-</span><span />
              </li>
            ))}
      </ul>
    </div>
  );
}

const Row = memo(function Row({ entry: { signature, slot, signer, kind }, age, fresh, creator }: { entry: Entry; age: string; fresh: boolean; creator: boolean }) {
  const { name, tone, light, says } = KINDS[kind];
  const here = useRef<HTMLLIElement>(null);
  // Only when it comes: later it is no longer new.
  const flash = useRef(fresh);
  useEffect(() => {
    if (flash.current && !matchMedia("(prefers-reduced-motion: reduce)").matches) here.current?.animate([{ backgroundColor: light }, {}], { duration: 2000, easing: "ease-out" });
    flash.current = false;
  }, [light]);
  return (
    <li ref={here} className="border-b border-white/[0.06]">
      <div className={`${COLUMNS} h-10 text-[15px] tabular-nums transition-colors hover:bg-white/[0.06]`}>
        <a href={elsewhere("block", slot)} target="_blank" rel="noreferrer" className="w-fit text-white/75 transition-colors hover:text-white hover:underline max-sm:hidden">{count(slot)}</a>
        <span className="text-white/65">{age}</span>
        <span title={says} className={`font-semibold ${tone}`}>{name}</span>
        <a href={elsewhere("address", signer)} target="_blank" rel="noreferrer nofollow" title={signer} className="flex w-fit max-w-full items-center gap-2 font-mono text-[14px] text-white/75 transition-colors hover:text-white hover:underline">
          {short(signer, 4)}
          {creator && <span className="font-sans max-sm:hidden"><CreatorMark /></span>}
        </a>
        <a href={elsewhere("tx", signature)} target="_blank" rel="noreferrer nofollow" title={signature} className="w-fit truncate font-mono text-[14px] text-white/60 transition-colors hover:text-white hover:underline max-md:hidden">{short(signature, 10)}</a>
        <Look at={signature} kind="tx" />
      </div>
    </li>
  );
});
