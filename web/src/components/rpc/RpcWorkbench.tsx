"use client";

import { Check, Copy } from "@phosphor-icons/react";
import NumberFlow from "@number-flow/react";
import { useCallback, useEffect, useRef, useState } from "react";
import { Figures } from "@/components/Figures";
import { Fold } from "@/components/Fold";
import { Panorama } from "@/components/Panorama";
import { type Ask, Playground } from "@/components/rpc/Playground";
import { RpcBenchmark } from "@/components/rpc/RpcBenchmark";
import { askRpc, RPC_ENDPOINT, WS_ENDPOINT } from "@/lib/ask-rpc";
import { toClipboard } from "@/lib/clipboard";
import { atNode } from "@/lib/door";
import { count } from "@/lib/format";
import { METHODS } from "@/lib/methods";
import { watchSlots } from "@/lib/slots";
import { Tower } from "@/lib/tower";

/** Our RPC: its address, a tower that answers, all of its methods to try, and how fast it is. */
export function RpcWorkbench() {
  const [tower] = useState(() => new Tower());
  const [slot, setSlot] = useState(0);
  const [last, setLast] = useState<{ ms: number; inside: number | null } | null>(null);
  const newest = useRef(0);
  const field = useRef<HTMLDivElement>(null);

  useEffect(() => watchSlots(atNode(WS_ENDPOINT), (now) => {
    newest.current = now;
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

  // One question at the beginning, so that the tower shows what it does.
  useEffect(() => {
    const first = setTimeout(() => void ask("getSlot", []), 900);
    return () => clearTimeout(first);
  }, [ask]);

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
      <Figures items={[[METHODS.length, "methods"], [last?.inside == null ? "…" : last.inside < 0.01 ? "< 0.01 ms" : `${last.inside} ms`, "inside the node"], [slot ? count(slot) : "…", "newest block"]]} />
      <Playground ask={ask} newest={() => newest.current} />
      <RpcBenchmark />
      <Fold name="Code">
        <div className="grid gap-8">
          {SNIPPETS.map(([name, code]) => <Snippet key={name} name={name} code={code} />)}
        </div>
      </Fold>
    </>
  );
}

function useCopied(): [done: boolean, copy: (text: string) => void] {
  const [done, setDone] = useState(false);
  return [done, async (text) => {
    if (!(await toClipboard(text))) return;
    setDone(true);
    setTimeout(() => setDone(false), 1600);
  }];
}

function Address({ box }: { box: React.RefObject<HTMLDivElement | null> }) {
  const [done, copy] = useCopied();
  return (
    <div ref={box} className="flex h-[58px] w-0 min-w-full items-center gap-2 rounded-[13px] border border-white/25 bg-black/80 pl-4 pr-1.5">
      <span className="min-w-0 flex-1 truncate text-[17px] font-semibold sm:text-[19px]">{RPC_ENDPOINT}</span>
      <button type="button" onClick={() => copy(RPC_ENDPOINT)} aria-label="Copy the address" className="flex h-[46px] min-w-[46px] items-center justify-center gap-2 rounded-[10px] bg-blood text-base font-[650] text-white sm:px-4">
        {done ? <Check size={18} weight="bold" /> : <Copy size={18} weight="bold" />} <span className="max-sm:hidden">{done ? "Copied" : "Copy"}</span>
      </button>
    </div>
  );
}

const SNIPPETS: [name: string, code: string][] = [
  ["curl", `curl ${RPC_ENDPOINT} \\
  -H "Content-Type: application/json" \\
  -d '{"jsonrpc":"2.0","id":1,"method":"getSlot"}'`],
  ["web3.js", `import { Connection } from "@solana/web3.js";

const connection = new Connection("${RPC_ENDPOINT}", {
  wsEndpoint: "${WS_ENDPOINT}",
});

console.log(await connection.getSlot());`],
  ["WebSocket", `const socket = new WebSocket("${WS_ENDPOINT}");

socket.onopen = () => socket.send(JSON.stringify({
  jsonrpc: "2.0", id: 1, method: "slotSubscribe", params: [],
}));
socket.onmessage = ({ data }) => console.log(JSON.parse(data));`],
];

function Snippet({ name, code }: { name: string; code: string }) {
  const [done, copy] = useCopied();
  return (
    <div className="min-w-0">
      <div className="flex items-center justify-between gap-4">
        <h3 className="text-[19px] font-semibold">{name}</h3>
        <button type="button" onClick={() => copy(code)} className="h-10 text-[17px] font-semibold text-accent hover:text-white">{done ? "Copied" : "Copy"}</button>
      </div>
      <pre className="mt-2 overflow-x-auto rounded-[13px] bg-black p-5 font-mono text-[15px] leading-[1.7] text-[#ffdac8]">{code}</pre>
    </div>
  );
}
