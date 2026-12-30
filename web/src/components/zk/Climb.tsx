"use client";

import { MagnifyingGlass } from "@phosphor-icons/react";
import Link from "next/link";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { Note } from "@/components/Note";
import { BlockLink } from "@/components/Proof";
import { Ascent, type Spot } from "@/lib/ascent";
import { askRpc } from "@/lib/ask-rpc";
import { type Found, prove, TOKENS } from "@/lib/compressed";
import { count, short } from "@/lib/format";
import { usePixels } from "@/lib/use-pixels";

/** Both ends of a name, longer ones where there is room. */
const Ends = ({ of }: { of: string }) => <span title={of}><span className="sm:hidden">{short(of, 4)}</span><span className="max-sm:hidden">{short(of)}</span></span>;
export const Owner = ({ of }: { of: string }) => (of === TOKENS ? <span title={of}>Compressed Token</span> : <Ends of={of} />);
const Address = ({ of, children }: { of: string; children?: ReactNode }) => <Link href={`/explorer/address/${of}`} prefetch={false} className="transition-colors hover:text-accent">{children ?? <Ends of={of} />}</Link>;

/** What is known about an account, name by name. */
function factsOf({ account, token, steps, queue }: Found): [name: string, value: ReactNode][] {
  const { hash, owner, lamports, data, tree, leafIndex, slotCreated, signature } = account;
  return [
    ["Account", <Ends key="a" of={hash} />],
    ["Owner", <Address key="o" of={owner}><Owner of={owner} /></Address>],
    ["Holds", token ? <>{token.amount.toLocaleString("en-US", { maximumFractionDigits: 6 })} of <Address of={token.mint} /></> : lamports ? `${lamports / 1e9} SOL` : `${count(data ? atob(data.data).length : 0)} bytes`],
    ["Leaf", count(leafIndex)],
    ["Tree", <Address key="t" of={tree} />],
    queue ? ["Queue", <Address key="q" of={queue.address} />] : ["Root", <Ends key="r" of={steps?.at(-1)?.both ?? ""} />],
    ["Made in block", <BlockLink key="b" slot={slotCreated} />],
    ["Transaction", <Link key="x" href={`/explorer/tx/${signature}`} prefetch={false} className="transition-colors hover:text-accent"><Ends of={signature} /></Link>],
  ];
}

/** The node names the transaction that has spent an account. */
const SIGNATURE = /([1-9A-HJ-NP-Za-km-z]{80,90})/;

/** A compressed account and the proof that it is there. The browser computes every hash of it. */
export function Climb({ wanted, onWant }: { wanted: string; onWant: (text: string) => void }) {
  const [found, setFound] = useState<Found | null>(null);
  const [says, setSays] = useState("");
  const [text, setText] = useState("");
  const [on, setOn] = useState<Spot | null>(null);
  const scene = useRef<Ascent>(null);
  scene.current ??= new Ascent();
  const canvas = usePixels((width) => (width < 640 ? 2 : 4), 20, (field, seconds) => scene.current!.paint(field, seconds));

  useEffect(() => {
    let gone = false;
    const tell = (next: Found | null, why = "") => {
      if (gone) return;
      setFound(next);
      setSays(why);
      setOn(null);
      scene.current!.show(next, performance.now() / 1000);
    };
    prove(wanted, askRpc).then(tell, (why: Error) => tell(null, why.message));
    return () => {
      gone = true;
    };
  }, [wanted]);

  const wide = scene.current.across;
  const said = found?.queue ? "queue" : "tree";
  const hashes = (found?.steps?.length ?? 0) + 1;
  return (
    <section id="account" className="card scroll-mt-24 p-5 sm:p-8">
      <div className="flex flex-wrap items-center justify-between gap-x-8 gap-y-4">
        <h2 className="font-display text-[28px] leading-[1.13]">Prove an account</h2>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (text.trim()) onWant(text.trim());
          }}
          className="flex h-14 w-full items-center gap-3 rounded-[14px] border border-white/15 bg-black/40 px-4 transition-colors focus-within:border-white/60 lg:w-[30rem]"
        >
          <MagnifyingGlass size={22} className="shrink-0 text-white/60" />
          <input value={text} onChange={(event) => setText(event.target.value)} placeholder="Hash or address" aria-label="Hash or address of a compressed account" spellCheck={false} autoComplete="off" className="h-full min-w-0 flex-1 bg-transparent text-[17px] outline-none placeholder:text-white/50" />
          <button type="submit" className="-mr-2 h-10 rounded-[10px] bg-white/10 px-4 text-[16px] font-semibold transition-colors hover:bg-white/18">Find</button>
        </form>
      </div>
      <div
        className="@container relative mt-7 h-[190px] sm:h-[250px]"
        onPointerMove={({ currentTarget, clientX, clientY }) => {
          const { left, top, width } = currentTarget.getBoundingClientRect();
          const size = width / scene.current!.across;
          setOn(scene.current!.at((clientX - left) / size, (clientY - top) / size));
        }}
        onPointerLeave={() => {
          scene.current!.leave();
          setOn(null);
        }}
      >
        <canvas ref={canvas} aria-hidden className="absolute left-0 top-0 [image-rendering:pixelated]" />
        {on && (
          <div className="pointer-events-none absolute z-10" style={{ left: `${(on.x / wide) * 100}%`, top: `calc(${on.y + (on.below ? 6 : -4)} * 100cqw / ${wide})`, transform: `translate(${on.x > wide * 0.75 ? "-88%" : on.x < wide * 0.25 ? "-12%" : "-50%"}, ${on.below ? 0 : -100}%)` }}>
            {"step" in on ? (
              <Note title={`Step ${on.i + 1} of ${found?.steps?.length}`}>
                <p className="text-white/80">{short(on.step.beside)} joins</p>
                <p className="font-semibold text-accent">{short(on.step.both)}</p>
              </Note>
            ) : (
              <Note title={`Leaf ${count(on.leaf)}`}><p className="text-white/80">{on.hash ? short(on.hash) : "Spent"}</p></Note>
            )}
          </div>
        )}
      </div>
      <div aria-live="polite" className="mt-6 min-h-[92px]">
        {found && (
          <>
            <p className={`figures text-[clamp(1.9rem,5vw,2.4rem)] ${found.holds ? "" : "text-accent"}`}>It is {found.holds ? "" : "not "}in the {said}</p>
            <p className="mt-2 max-w-[76ch] text-pretty text-[17px] leading-relaxed text-white/75">
              Your browser computed {hashes === 1 ? "its hash" : `${hashes} hashes`} in {Math.max(Math.round(found.ms), 1)} ms. {found.holds ? (hashes === 1 ? "It stands" : "The last one stands") : "It does not stand"} at byte {count(found.at)} of the {said}’s account.
            </p>
          </>
        )}
        {says && <p className="max-w-[76ch] text-pretty text-[17px] leading-relaxed text-white/75 [overflow-wrap:anywhere]">{says.split(SIGNATURE).map((part, i) => (i % 2 ? <Link key={i} href={`/explorer/tx/${part}`} prefetch={false} className="font-semibold text-white transition-colors hover:text-accent"><Ends of={part} /></Link> : part))}</p>}
      </div>
      {found && (
        <dl className="mt-5 grid grid-cols-2 gap-x-8 gap-y-5 border-t border-white/10 pt-6 lg:grid-cols-4">
          {factsOf(found).map(([name, value]) => (
            <div key={name} className="min-w-0">
              <dt className="text-[16px] text-white/60">{name}</dt>
              <dd className="mt-0.5 truncate text-[17px] font-semibold tabular-nums">{value}</dd>
            </div>
          ))}
        </dl>
      )}
    </section>
  );
}
