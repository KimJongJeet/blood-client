"use client";

import { type CSSProperties, useCallback, useEffect, useRef, useState } from "react";
import { FORGERY } from "@/lib/art-verify";
import { Bridge, hangs } from "@/lib/bridge";
import { useCopied } from "@/lib/use-copied";
import { type Answer, type Asked, addressOf, ask, check, codeOf, forge, KINDS, type Step, stepsOf } from "@/lib/verify-page";
import { Panorama } from "../Panorama";
import { Pixels } from "../Pixels";
import { Links } from "./Links";

/** From one link to the next. */
const BEAT = 260;
const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));
const percent = (part: number) => `${(part * 100).toFixed(2)}%`;
const PHONE = "(width < 64rem)";

/** The whole page: an answer of our node is checked link by link, and whoever tampers with it sees the bridge slam shut.
 *  What is checked and what it means stands in `lib/verify-page.ts`. */
export function Gate() {
  const [bridge] = useState(() => new Bridge());
  const [query, setQuery] = useState("");
  const [asked, setAsked] = useState<Asked | null>(null);
  /** What came out before anybody lied, and what came out last. */
  const [honest, setHonest] = useState<Answer | null>(null);
  const [answer, setAnswer] = useState<Answer | null>(null);
  const [kind, setKind] = useState<string | null>(null);
  /** So many links have been looked at. */
  const [seen, setSeen] = useState(0);
  const [phase, setPhase] = useState<"asks" | "checks" | "knows">("asks");
  const turn = useRef(0);
  const names = useRef<HTMLOListElement>(null);
  const picture = useRef<HTMLDivElement>(null);

  /** Lets the links light up one after the other, and says what came out once the last one has been looked at. */
  const show = useCallback(async (found: Answer, mine: number) => {
    setAnswer(found);
    setSeen(0);
    setPhase("checks");
    bridge.hang(found.steps.length || 6);
    for (const [i, { ok }] of found.steps.entries()) {
      if (!bridge.calm) await wait(BEAT);
      if (turn.current !== mine) return;
      if (ok !== null) bridge.look(i, ok);
      setSeen(i + 1);
      if (ok === false) break;
    }
    bridge.end(found.outcome);
    if (!bridge.calm) await wait(BEAT);
    if (turn.current === mine) setPhase("knows");
  }, [bridge]);

  const start = useCallback(async (wanted: string) => {
    const mine = ++turn.current;
    bridge.raise();
    setKind(null);
    setSeen(0);
    setPhase("asks");
    const next = await ask(wanted);
    const found = await check(next);
    if (turn.current !== mine) return;
    setAsked(next);
    setHonest(found);
    await show(found, mine);
  }, [bridge, show]);

  const lie = async (wanted: string) => {
    if (!asked || phase === "asks") return;
    const mine = ++turn.current;
    const next = wanted === kind ? null : wanted;
    setKind(next);
    if (matchMedia(PHONE).matches) picture.current?.scrollIntoView({ block: "nearest", behavior: bridge.calm ? "auto" : "smooth" });
    const found = await check(next ? forge(asked, next) : asked);
    if (turn.current === mine) await show(found, mine);
  };

  useEffect(() => {
    bridge.calm = matchMedia("(prefers-reduced-motion: reduce)").matches;
    bridge.sinks = (part) => names.current && (names.current.style.transform = `translateY(${percent(part)})`);
    void start("");
  }, [bridge, start]);

  const steps = answer?.steps.length ? answer.steps : stepsOf(answer?.subject ?? "tx");
  const none = answer?.outcome === "no answer";

  return (
    <>
      <div ref={picture} className="scroll-mt-20 max-lg:[&>header>div>div:last-child]:h-[404px] sm:max-lg:[&>header>div>div:last-child]:h-[520px]">
        <Panorama title="Check us" lead="Your browser checks the proof itself." show={bridge} high="lg:min-h-[600px]" over={<Names box={names} steps={steps} seen={seen} />}>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              void start(query);
            }}
            className="flex h-14 w-full items-center gap-2 rounded-[14px] border border-white/20 bg-black pl-3.5 pr-1.5 transition-colors focus-within:border-white/50 sm:pl-4 lg:w-[416px]"
          >
            <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Transaction or address" aria-label="A transaction, an address or a slot" spellCheck={false} autoComplete="off" autoCapitalize="none" className="h-full w-0 min-w-0 flex-1 bg-transparent text-[16px] outline-none placeholder:text-white/55 sm:text-[17px]" />
            <button type="submit" className="h-11 shrink-0 rounded-[10px] bg-blood px-3.5 text-[16px] font-bold transition-colors hover:bg-[#e8323d] sm:px-4">Check it</button>
          </form>

          <div className={`mt-6 min-h-[244px] transition-opacity duration-200 sm:min-h-[172px] ${phase === "asks" ? "opacity-0" : ""}`}>
            {answer && (
              <>
                <dl className="flex flex-wrap gap-x-6 gap-y-3">
                  {Object.entries(answer.claim).map(([name, value]) => (
                    <div key={name}>
                      <dt className="text-[15px] text-white/65">{name}</dt>
                      <dd className={`mt-0.5 text-[17px] font-semibold tabular-nums ${kind && honest?.claim[name] !== value ? "text-accent" : ""}`}>{value}</dd>
                    </div>
                  ))}
                </dl>
                <div aria-live="polite" className={`mt-5 transition-opacity duration-200 ${phase === "knows" ? "" : "opacity-0"}`}>
                  {phase === "knows" && (
                    <>
                      <h2 className={`font-display text-[34px] leading-[1.08] sm:text-[40px] ${answer.outcome === "refused" ? "text-accent" : ""}`}>
                        {answer.title}
                        {answer.ms > 0 && <span className="ml-3 font-sans text-[18px] font-semibold tracking-normal text-white/65">{Math.max(Math.round(answer.ms), 1)} ms</span>}
                      </h2>
                      <p className="mt-2 max-w-[34ch] text-pretty text-[18px] leading-[1.5] text-white/85">{answer.why}</p>
                    </>
                  )}
                </div>
              </>
            )}
          </div>
        </Panorama>
      </div>

      <div className={`mt-9 grid items-start gap-x-6 gap-y-9 ${none ? "" : "xl:grid-cols-[minmax(0,1fr)_320px]"}`}>
        {!none && (
          <section className="xl:sticky xl:top-[72px] xl:pt-8">
            <h2 className="font-display text-[28px] leading-[1.13]">Try to fool it</h2>
            <ul className="mt-5 grid auto-rows-fr grid-cols-2 gap-3 sm:grid-cols-4 sm:gap-4 xl:grid-cols-2">
              {KINDS[asked?.subject ?? "tx"].map(({ id, name }) => (
                <li key={id}>
                  <button type="button" onClick={() => void lie(id)} aria-pressed={kind === id} className={`card group flex h-full w-full flex-col items-center bg-[radial-gradient(circle_at_50%_38%,#3a0b14,transparent_68%)] px-2 pb-5 pt-7 transition-colors ${kind === id ? "border-accent" : "hover:border-blood"}`}>
                    <Pixels art={FORGERY[id] ?? ""} className="h-[88px] w-[96px] transition-transform duration-300 ease-out group-hover:-translate-y-1" />
                    <span className="mt-4 text-balance text-center font-display text-[19px] leading-tight">{name}</span>
                  </button>
                </li>
              ))}
            </ul>
          </section>
        )}
        {!none && <Links address={asked ? addressOf(asked) : ""} steps={steps} honest={honest?.steps ?? []} seen={seen} why={answer?.why ?? ""} />}
      </div>

      <Code text={codeOf(asked)} />
    </>
  );
}

/** The names of the links, each beside its own in the picture. */
function Names({ box, steps, seen }: { box: React.RefObject<HTMLOListElement | null>; steps: Step[]; seen: number }) {
  const [wide, narrow] = [hangs(steps.length, false), hangs(steps.length, true)];
  return (
    <ol ref={box} className="absolute inset-0">
      {steps.map(({ id, name, ok }, i) => {
        const place = { "--y": percent(wide.top + wide.pitch * (i + 0.5)), "--ty": percent(narrow.top + narrow.pitch * (i + 0.5)) } as CSSProperties;
        const tint = i >= seen || ok === null ? "text-white/55" : ok ? "text-white" : "text-accent";
        return <li key={id} style={place} className={`absolute left-[42px] top-[var(--ty)] -translate-y-1/2 whitespace-nowrap text-[18px] font-semibold leading-none transition-colors duration-200 min-[514px]:left-[62px] lg:left-[112px] lg:top-[var(--y)] lg:text-[20px] ${tint}`}>{name}</li>;
      })}
    </ol>
  );
}

/** How anybody checks the same on a computer of their own. */
function Code({ text }: { text: string }) {
  const [done, copy] = useCopied();
  return (
    <section className="card mt-9 p-5 sm:p-8">
      <div className="flex items-center justify-between gap-4">
        <h2 className="font-display text-[28px] leading-[1.13]">Check it without this page</h2>
        <button type="button" onClick={() => copy(text)} className="h-11 text-[17px] font-semibold text-accent hover:text-white">{done ? "Copied" : "Copy"}</button>
      </div>
      <pre className="mt-3 overflow-x-auto rounded-[13px] bg-black p-5 font-mono text-[15px] leading-[1.7] text-[#ffdac8]">{text}</pre>
    </section>
  );
}
