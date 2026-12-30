"use client";

import { type ReactNode, useEffect, useMemo, useRef } from "react";

const WORDS = /(\/\/.*$)|("[^"]*")|(@\w+)|\b(\d[\w]*)\b|\b(namespace|pub|priv|fn|let|struct|enum|service|layer|extern|linear|const|if|else|return|for|in|try|catch|fail|fails|needs|provide|requires|move|match|while|true|false)\b|\b(u8|u16|u32|u64|u128|i64|bool)\b/g;
/** What a comment, a text, an attribute, a number, a word of the language and a type look like. */
const LOOK = ["text-white/55", "text-[#ffdac8]", "text-accent", "text-[#ffb49d]", "font-bold text-[#ff6f68]", "text-[#ffb49d]"];

/** A line of the program with its words in colour. */
function inked(line: string): ReactNode[] {
  const out: ReactNode[] = [];
  let at = 0;
  for (const found of line.matchAll(WORDS)) {
    out.push(line.slice(at, found.index), <span key={found.index} className={LOOK[found.slice(1).findIndex(Boolean)]}>{found[0]}</span>);
    at = found.index + found[0].length;
  }
  out.push(line.slice(at));
  return out;
}

/** The coloured lines and the field over them break at the same places only while these are the same. */
const SHEET = "whitespace-pre-wrap [overflow-wrap:anywhere] pl-[46px] pr-3 sm:pl-[58px]";

/** Where one writes. What the compiler refuses is said right under the line it means. */
export function Editor({ source, onChange, onRun, wrong }: { source: string; onChange: (source: string) => void; onRun: () => void; wrong: { line: number; says: string } | null }) {
  const box = useRef<HTMLDivElement>(null);
  const place = useRef<HTMLDivElement>(null);
  const lines = useMemo(() => source.split("\n").map(inked), [source]);

  useEffect(() => {
    if (!wrong || !box.current || !place.current) return;
    box.current.scrollTo({ top: Math.max(place.current.offsetTop - box.current.clientHeight * 0.45, 0), behavior: "smooth" });
    // On a phone one first sees the vessel break and then the line that did it.
    const later = setTimeout(() => box.current?.scrollIntoView({ block: "nearest", behavior: "smooth" }), 1400);
    return () => clearTimeout(later);
  }, [wrong]);

  return (
    <div ref={box} className="relative h-[340px] scroll-mb-24 scroll-mt-20 overflow-y-auto overflow-x-hidden overscroll-contain font-mono text-[16px] leading-[27px] [scrollbar-color:#6e1021_transparent] [scrollbar-width:thin] lg:h-0 lg:min-h-0 lg:flex-1">
      <div className="relative min-h-full pb-20 pt-4 text-[#fff4ec]">
        <div aria-hidden>
          {lines.map((line, i) => {
            const here = wrong?.line === i + 1;
            return (
              <div key={i} ref={here ? place : undefined} className={`relative min-h-[27px] ${SHEET} ${here ? "z-[1] bg-blood/45" : ""}`}>
                <span className={`absolute left-0 w-[34px] select-none text-right sm:w-[42px] ${here ? "font-bold text-white" : "text-white/35"}`}>{i + 1}</span>
                {line}
                {here && <p className={`absolute inset-x-0 top-full bg-blood py-3 font-sans text-[19px] font-semibold leading-[1.35] text-white ${SHEET}`}><Said text={wrong.says} /></p>}
              </div>
            );
          })}
        </div>
        <textarea
          value={source}
          onChange={(event) => onChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
              event.preventDefault();
              onRun();
            } else if (event.key === "Tab" && !event.shiftKey) {
              event.preventDefault();
              document.execCommand("insertText", false, "    ");
            }
          }}
          aria-label="Your program"
          spellCheck={false}
          autoCapitalize="off"
          autoComplete="off"
          autoCorrect="off"
          className={`absolute inset-0 z-[2] h-full w-full resize-none overflow-hidden bg-transparent pb-20 pt-4 text-transparent caret-white outline-none selection:bg-blood/50 selection:text-transparent ${SHEET}`}
        />
      </div>
    </div>
  );
}

/** A sentence of the compiler, with what stands in backticks as code. */
export function Said({ text }: { text: string }) {
  return text.split("`").map((part, i) => (i % 2 ? <code key={i} className="font-mono text-[0.95em]">{part}</code> : part));
}
