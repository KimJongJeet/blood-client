"use client";

import NumberFlow from "@number-flow/react";
import { Fragment, useRef, useState } from "react";
import { FindMethod } from "@/components/rpc/FindMethod";
import { type Answer, askRpc } from "@/lib/ask-rpc";
import { BLOOD, EXAMPLES, METHODS, type Want } from "@/lib/methods";
import { usePixels } from "@/lib/use-pixels";
import { CELL, Wall } from "@/lib/wall";

export type Ask = (method: string, params: unknown) => Promise<Answer>;

/** Blocks behind the newest one, so that nobody asks for one that is still on its way. */
const BEHIND = 40;

/** Something real for the field: the newest there is of what changes all the time. */
async function example(want: Want, slot: number): Promise<string> {
  if (want === "Block") return slot ? String(slot - BEHIND) : "";
  if (want === "Signature") return ((await askRpc("getSignaturesForAddress", [BLOOD, { limit: 1 }])).result as { signature: string }[] | undefined)?.[0]?.signature ?? "";
  if (want === "Blockhash") return ((await askRpc("getLatestBlockhash", [])).result as { value: { blockhash: string } } | undefined)?.value.blockhash ?? "";
  return EXAMPLES[want] ?? "";
}

/** A long name goes on in the next line at one of its capitals. */
const Name = ({ of }: { of: string }) => of.split(/(?=[A-Z])/).map((part, i) => <Fragment key={i}>{i > 0 && <wbr />}{part}</Fragment>);

/** All methods as drops. The one that is picked stands beside them, to be asked. */
export function Playground({ ask, newest }: { ask: Ask; newest: () => number }) {
  const [wall] = useState(() => new Wall(METHODS.length));
  const [chosen, setChosen] = useState(0);
  const [over, setOver] = useState<number | null>(null);
  const [value, setValue] = useState("");
  const [answer, setAnswer] = useState<Answer | null>(null);
  const [busy, setBusy] = useState(false);
  const turn = useRef(0);
  const pipes = useRef<HTMLDivElement>(null);
  const canvas = usePixels(CELL.dot, 20, (field, seconds) => wall.paint(field, seconds));
  const method = METHODS[chosen];
  const named = METHODS[over ?? chosen];

  const point = (i: number | null) => {
    wall.over = i;
    setOver(i);
  };
  /** On a phone the wall is longer than the screen. */
  const reach = (i: number) => {
    const box = pipes.current;
    const drop = box?.querySelectorAll("li")[i];
    if (box && drop) box.scrollTo({ left: drop.offsetLeft - (box.clientWidth - drop.clientWidth) / 2, behavior: "smooth" });
  };
  const pick = async (i: number) => {
    const mine = ++turn.current;
    wall.release(i);
    wall.chosen = i;
    setChosen(i);
    setAnswer(null);
    setValue("");
    const { want } = METHODS[i];
    const given = want ? await example(want, newest()) : "";
    if (mine === turn.current) setValue((typed) => typed || given);
  };
  const send = async (event: React.FormEvent) => {
    event.preventDefault();
    const mine = turn.current;
    let params: unknown;
    try {
      params = method.params(value.trim());
    } catch {
      return setAnswer({ ms: 0, inside: null, text: "", size: 0, problem: "That cannot be read." });
    }
    setBusy(true);
    const came = await ask(method.name, params);
    if (mine === turn.current) setAnswer(came);
    setBusy(false);
  };

  return (
    <section id="playground" className="card mt-5 grid grid-cols-[minmax(0,1fr)] overflow-hidden lg:grid-cols-[540px_minmax(0,1fr)] lg:grid-rows-[auto_1fr] lg:gap-x-10 lg:gap-y-7 lg:p-8">
      <FindMethod
        className="max-lg:m-4 max-lg:mb-1 lg:col-start-2"
        onFound={(found, i) => {
          wall.found = found;
          point(found && i >= 0 ? i : null);
          if (found && i >= 0) reach(i);
        }}
        onPick={(i) => {
          reach(i);
          void pick(i);
        }}
      />

      <div ref={pipes} className="overflow-x-auto max-lg:border-b max-lg:border-white/10 max-lg:pt-3 lg:col-start-1 lg:row-span-2 lg:row-start-1">
        <ul className="relative grid w-max auto-cols-[60px] grid-flow-col grid-rows-[repeat(4,66px)] pb-3 lg:grid-flow-row lg:auto-rows-[66px] lg:grid-cols-[repeat(9,60px)] lg:grid-rows-none lg:pb-0" onPointerLeave={() => point(null)}>
          <canvas ref={canvas} aria-hidden className="absolute left-0 top-0 [image-rendering:pixelated]" />
          {METHODS.map(({ name }, i) => (
            <li key={name} className="relative">
              <button type="button" aria-label={name} aria-pressed={i === chosen} onPointerEnter={(event) => event.pointerType === "mouse" && point(i)} onFocus={() => point(i)} onBlur={() => point(null)} onClick={() => void pick(i)} className="block size-full" />
            </li>
          ))}
        </ul>
      </div>

      <div className="flex min-w-0 flex-col p-5 lg:col-start-2 lg:p-0">
        <h2 className={`font-display text-[1.6rem] leading-[1.15] transition-colors max-lg:min-h-[2.3em] lg:text-[1.9rem] ${over !== null && over !== chosen ? "text-accent" : ""}`}><Name of={named.name} /></h2>
        <form onSubmit={send} className="mt-5 flex gap-3">
          {method.want && (
            <input value={value} onChange={(event) => setValue(event.target.value)} placeholder={method.want} aria-label={method.want} spellCheck={false} autoComplete="off" className="h-[54px] min-w-0 flex-1 rounded-[13px] border border-white/20 bg-black/75 px-4 text-[17px] outline-none placeholder:text-white/50 focus:border-white/45" />
          )}
          <button type="submit" disabled={busy || (!!method.want && !value.trim())} className="h-[54px] rounded-[13px] bg-blood px-8 text-[17px] font-[650] text-white transition-opacity disabled:opacity-50">Send</button>
        </form>
        <div className="mt-6 min-h-[270px]" aria-live="polite">
          {answer && !answer.problem && (
            <>
              <p className="figures text-[clamp(2.6rem,5vw,3.6rem)]"><NumberFlow value={answer.ms} suffix=" ms" locales="en-US" /></p>
              <pre className="mt-5 max-h-[196px] overflow-auto whitespace-pre-wrap font-mono text-[15px] leading-[1.6] text-[#ffdac8] [overflow-wrap:anywhere]">{answer.text}</pre>
            </>
          )}
          {answer?.problem && <p role="alert" className="text-[18px] leading-[1.5] text-accent">{answer.problem}</p>}
        </div>
      </div>
    </section>
  );
}
