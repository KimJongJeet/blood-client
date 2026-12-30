"use client";

import { MagnifyingGlass, X } from "@phosphor-icons/react";
import NumberFlow from "@number-flow/react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { FIRST, Group, type Mark } from "@/components/rpc/Methods";
import { paramsOf, Question } from "@/components/rpc/Question";
import { type Answer, askRpc } from "@/lib/ask-rpc";
import { findExamples } from "@/lib/examples";
import { findMethods, GROUPS, METHODS, sends } from "@/lib/methods";

export type Ask = (method: string, params: unknown) => Promise<Answer>;

/** So many are asked at the same time when all of them are. */
const AT_ONCE = 3;
const NARROW = "(width < 64rem)";
const usePhone = () => useSyncExternalStore((tell) => {
  const narrow = matchMedia(NARROW);
  narrow.addEventListener("change", tell);
  return () => narrow.removeEventListener("change", tell);
}, () => matchMedia(NARROW).matches, () => false);

const groupOf = (i: number) => FIRST.findLastIndex((first) => first <= i);

/** All methods by name, each a drop on the vein of its group that fills when it answers, and the chosen one to be asked. */
export function Playground({ ask }: { ask: Ask }) {
  const phone = usePhone();
  const [example] = useState(() => findExamples(askRpc));
  const [marks, setMarks] = useState<Record<number, Mark>>({});
  const [answers, setAnswers] = useState<Record<number, { value: string; answer: Answer }>>({});
  const [chosen, setChosen] = useState(0);
  const [open, setOpen] = useState(false);
  const [group, setGroup] = useState(0);
  const [value, setValue] = useState("");
  const [text, setText] = useState("");
  const [running, setRunning] = useState(false);
  const turn = useRef(0);
  const gone = useRef(false);
  const list = useRef<HTMLDivElement>(null);
  const tabs = useRef<HTMLDivElement>(null);
  const held = useRef<{ name: string; top: number } | null>(null);
  const found = useMemo(() => (text.trim() ? findMethods(text) : null), [text]);
  const only = useMemo(() => found && new Set(found), [found]);
  const full = Object.values(marks).filter(({ state }) => state === "full").length;

  const put = useCallback(async (i: number, given: string) => {
    const wanted = paramsOf(METHODS[i], given);
    if (!wanted) return;
    setMarks((all) => ({ ...all, [i]: { state: "asked", inside: null } }));
    const answer = await ask(METHODS[i].name, wanted.params);
    if (gone.current) return;
    setAnswers((all) => ({ ...all, [i]: { value: given, answer } }));
    setMarks((all) => ({ ...all, [i]: { state: answer.problem ? "refused" : "full", inside: answer.inside } }));
  }, [ask]);

  /** Shows a method. The first time it is asked at once, unless it sends something. */
  const show = useCallback(async (i: number, known: { value: string } | undefined) => {
    const mine = ++turn.current;
    setChosen(i);
    setGroup(groupOf(i));
    setValue(known?.value ?? "");
    if (known || sends(METHODS[i])) return;
    const { want } = METHODS[i];
    const given = want ? await example(want) : "";
    if (mine !== turn.current || gone.current) return;
    setValue((typed) => typed || given);
    if (given || !want) await put(i, given);
  }, [example, put]);

  const latest = useRef({ answers, chosen, open, phone, show });
  latest.current = { answers, chosen, open, phone, show };
  const pick = useCallback((i: number) => {
    const now = latest.current;
    const again = now.phone && now.open && i === now.chosen;
    const row = list.current?.querySelector(`[data-method="${METHODS[i].name}"]`);
    if (now.phone && row) held.current = { name: METHODS[i].name, top: row.getBoundingClientRect().top };
    setOpen(!again);
    if (!again) void now.show(i, now.answers[i]);
  }, []);
  // What opens under a name takes the place of what was open above it: the name stays under the finger.
  useLayoutEffect(() => {
    const row = held.current && list.current?.querySelector(`[data-method="${held.current.name}"]`);
    if (row) scrollBy(0, row.getBoundingClientRect().top - held.current!.top);
    held.current = null;
  }, [chosen, open]);

  // The tab of the group is in sight, also when a method was found by its name.
  useEffect(() => {
    const tab = tabs.current?.children[group] as HTMLElement | undefined;
    if (tab) tabs.current!.scrollTo({ left: tab.offsetLeft - (tabs.current!.clientWidth - tab.clientWidth) / 2, behavior: "smooth" });
  }, [group, only]);

  useEffect(() => {
    gone.current = false;
    const first = setTimeout(() => void latest.current.show(0, undefined), 700);
    return () => {
      gone.current = true;
      clearTimeout(first);
    };
  }, []);

  const askAll = async () => {
    setRunning(true);
    setMarks({});
    const left = METHODS.keys();
    await Promise.all(Array.from({ length: AT_ONCE }, async () => {
      for (const i of left) {
        if (gone.current) return;
        if (sends(METHODS[i])) continue;
        const { want } = METHODS[i];
        await put(i, want ? await example(want) : "");
      }
    }));
    setRunning(false);
  };

  const panel = (
    <Question
      method={METHODS[chosen]}
      value={value}
      onValue={setValue}
      onSend={() => void put(chosen, value)}
      busy={marks[chosen]?.state === "asked"}
      answer={answers[chosen]?.answer ?? null}
      className={phone ? "my-2 rounded-[16px] border border-white/15 bg-panel p-4" : "card p-6"}
    />
  );
  const groups = (from: number, to: number) => GROUPS.slice(from, to).map((_, n) => (
    <Group key={from + n} g={from + n} marks={marks} chosen={chosen} only={only} onPick={pick} under={phone ? open && panel : undefined} className={only || from + n === group ? "" : "max-lg:hidden"} />
  ));

  return (
    <section id="playground" className="mt-9">
      <div className="flex flex-wrap items-center gap-3 lg:gap-5">
        <form
          role="search"
          onSubmit={(event) => {
            event.preventDefault();
            if (found?.length) pick(found[0]);
          }}
          className="flex h-[58px] min-w-0 flex-1 basis-[280px] items-center gap-3 rounded-[14px] border border-white/20 bg-black/75 pl-4 pr-1.5 transition-colors focus-within:border-white/45"
        >
          <MagnifyingGlass size={22} weight="bold" aria-hidden className="shrink-0 text-white/60" />
          <input value={text} onChange={(event) => setText(event.target.value)} onKeyDown={(event) => event.key === "Escape" && setText("")} placeholder="Find a method" aria-label="Find a method" spellCheck={false} autoComplete="off" autoCapitalize="none" className="h-full w-0 min-w-0 flex-1 bg-transparent text-[18px] text-bone outline-none placeholder:text-white/50" />
          {text && <button type="button" aria-label="Clear" onClick={() => setText("")} className="grid size-11 shrink-0 place-items-center rounded-[10px] text-white/60 transition-colors hover:text-white"><X size={19} weight="bold" /></button>}
        </form>
        <button type="button" disabled={running} onClick={() => void askAll()} className="flex h-[58px] items-center justify-center gap-3 rounded-[14px] bg-blood px-8 text-[19px] font-[650] text-white transition-[background-color,opacity] hover:bg-[#df2f34] active:translate-y-px disabled:pointer-events-none disabled:opacity-55 max-sm:w-full">Ask all {METHODS.length}</button>
        <p aria-live="polite" className="figures flex min-w-[150px] items-baseline gap-2 text-[34px] max-sm:w-full max-sm:justify-center"><NumberFlow value={full} /> <span className="text-[22px] text-white/65">of {METHODS.length}</span></p>
      </div>

      <div ref={tabs} role="group" aria-label="Groups" className={`relative -mx-[max(14px,4.5vw)] mt-5 flex gap-2 overflow-x-auto px-[max(14px,4.5vw)] [scrollbar-width:none] lg:hidden ${only ? "hidden" : ""}`}>
        {GROUPS.map(([name, methods], g) => {
          const share = methods.filter((_, n) => marks[FIRST[g] + n]?.state === "full").length / methods.length;
          return (
            <button key={name} type="button" aria-pressed={g === group} onClick={() => { setGroup(g); setOpen(false); }} className={`relative h-[48px] shrink-0 overflow-hidden whitespace-nowrap rounded-[12px] border px-4 text-[17px] font-semibold ${g === group ? "border-bone text-white" : "border-white/20 text-white/80"}`}>
              <span aria-hidden className="absolute inset-0 origin-bottom bg-[#951627] transition-transform duration-300" style={{ transform: `scaleY(${share})` }} />
              <span className="relative">{name}</span>
            </button>
          );
        })}
      </div>

      <div ref={list} className="mt-8 grid grid-cols-[minmax(0,1fr)] items-start gap-x-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_400px]">
        <div className="grid gap-11">{groups(0, 4)}</div>
        <div className="grid gap-11">{groups(4, 8)}</div>
        <aside className="sticky top-[78px] max-h-[calc(100dvh-96px)] overflow-y-auto [scrollbar-width:none] max-lg:hidden">{!phone && panel}</aside>
        {found?.length === 0 && <p className="text-[18px] text-white/75 lg:col-span-2 lg:row-start-1">There is no such method.</p>}
      </div>
    </section>
  );
}
