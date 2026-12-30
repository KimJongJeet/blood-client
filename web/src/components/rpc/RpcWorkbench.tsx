"use client";

import { Check, Copy } from "@phosphor-icons/react";
import NumberFlow from "@number-flow/react";
import { Fragment, useCallback, useEffect, useRef, useState } from "react";
import { Figures } from "@/components/Figures";
import { Panorama } from "@/components/Panorama";
import { Connect } from "@/components/rpc/Connect";
import { inMs } from "@/components/rpc/Methods";
import { type Ask, Playground } from "@/components/rpc/Playground";
import { RpcBenchmark } from "@/components/rpc/RpcBenchmark";
import { askRpc, RPC_ENDPOINT, WS_ENDPOINT } from "@/lib/ask-rpc";
import { count } from "@/lib/format";
import { METHODS } from "@/lib/methods";
import { watchSlots } from "@/lib/slots";
import { Tower } from "@/lib/tower";
import { useCopied } from "@/lib/use-copied";

/** Our RPC: its address, a tower that answers, all of its methods to try, and how fast it is. */
export function RpcWorkbench() {
  const [tower] = useState(() => new Tower());
  const [slot, setSlot] = useState(0);
  const [last, setLast] = useState<{ ms: number; inside: number | null } | null>(null);
  const field = useRef<HTMLDivElement>(null);

  useEffect(() => watchSlots(WS_ENDPOINT, (now) => {
    setSlot(now);
    tower.block(now);
  }), [tower]);

  // The vein comes out of the field, wherever that stands.
  useEffect(() => {
    const box = field.current!;
    const panel = box.closest("header")!;
    const place = () => {
      const [mine, whole] = [box.getBoundingClientRect(), panel.getBoundingClientRect()];
      const size = whole.width < 480 ? 2 : whole.width < 900 ? 3 : 4;
      const phone = matchMedia("(width < 64rem)").matches;
      tower.plug = { x: Math.round(((phone ? mine.left : mine.right) - whole.left) / size), y: Math.round((mine.top + mine.height / 2 - whole.top) / size) };
      tower.stale = true;
    };
    const watch = new ResizeObserver(place);
    watch.observe(panel);
    watch.observe(box);
    return () => watch.disconnect();
  }, [tower]);

  const ask = useCallback<Ask>(async (method, params) => {
    const back = tower.ask();
    const answer = await askRpc(method, params);
    if (answer.ms) back();
    if (!answer.problem) setLast({ ms: answer.ms, inside: answer.inside });
    return answer;
  }, [tower]);

  return (
    <>
      <Panorama
        title="Blood RPC"
        lead="Free Solana RPC, straight from our own node. No key."
        show={tower}
        over={last && <p className="figures absolute right-0 top-0 text-[40px] sm:text-[52px]"><NumberFlow value={last.ms} suffix=" ms" locales="en-US" /></p>}
      >
        <Address box={field} />
        <button type="button" onClick={() => void ask("getSlot", [])} className="mt-3 h-[50px] rounded-[13px] bg-bone px-7 text-[17px] font-[650] text-[#a90f1b] transition-colors hover:bg-white active:translate-y-px">Ask it</button>
      </Panorama>
      <Figures items={[[METHODS.length, "methods"], [last?.inside == null ? "…" : inMs(last.inside), "inside the node"], [slot ? count(slot) : "…", "newest block"]]} />
      <Playground ask={ask} />
      <Connect />
      <RpcBenchmark />
    </>
  );
}

function Address({ box }: { box: React.RefObject<HTMLDivElement | null> }) {
  const [done, copy] = useCopied();
  return (
    <div ref={box} className="flex min-h-[58px] w-0 min-w-full items-center gap-2 rounded-[13px] border border-white/25 bg-black/80 py-1.5 pl-4 pr-1.5">
      <span className="min-w-0 flex-1 text-[16px] font-semibold leading-[1.25] [overflow-wrap:anywhere] sm:text-[18px]">{RPC_ENDPOINT.split(/(?<=\w\/)/).map((part) => <Fragment key={part}>{part}<wbr /></Fragment>)}</span>
      <button type="button" onClick={() => copy(RPC_ENDPOINT)} aria-label="Copy the address" className="grid size-[46px] shrink-0 place-items-center rounded-[10px] bg-blood text-white transition-colors hover:bg-[#df2f34]">
        {done ? <Check size={20} weight="bold" /> : <Copy size={20} weight="bold" />}
      </button>
    </div>
  );
}
