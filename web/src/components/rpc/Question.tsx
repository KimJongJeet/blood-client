"use client";

import NumberFlow from "@number-flow/react";
import { inMs, Name } from "@/components/rpc/Methods";
import { type Answer, curlOf, questionOf } from "@/lib/ask-rpc";
import type { Method } from "@/lib/methods";
import { useCopied } from "@/lib/use-copied";

const CODE = "overflow-auto whitespace-pre-wrap rounded-[12px] bg-black px-4 py-3.5 font-mono text-[15px] leading-[1.6] text-[#ffdac8] [overflow-wrap:anywhere] [scrollbar-width:thin]";

/** What is sent for this value, or nothing if it cannot be read. */
export function paramsOf(method: Method, value: string): { params: unknown } | null {
  try {
    return { params: method.params(value.trim()) };
  } catch {
    return null;
  }
}

/** One method: what it wants to know, the question as it goes out, and the answer as it came. */
export function Question({ method, value, onValue, onSend, busy, answer, className = "" }: { method: Method; value: string; onValue: (value: string) => void; onSend: () => void; busy: boolean; answer: Answer | null; className?: string }) {
  const [done, copy] = useCopied();
  const given = paramsOf(method, value);
  const question = given ? questionOf(method.name, given.params) : "";
  return (
    <div className={className}>
      <h3 className="font-display text-[27px] leading-[1.12] max-lg:hidden"><Name of={method.name} /></h3>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          onSend();
        }}
        className="flex gap-2.5 lg:mt-5"
      >
        {method.want && (
          <input value={value} onChange={(event) => onValue(event.target.value)} placeholder={method.want} aria-label={method.want} spellCheck={false} autoComplete="off" autoCapitalize="none" className="h-[52px] w-0 min-w-0 flex-1 rounded-[12px] border border-white/20 bg-black/75 px-4 text-[17px] outline-none placeholder:text-white/50 focus:border-white/45" />
        )}
        <button type="submit" disabled={busy || !given || (!!method.want && !value.trim())} className={`h-[52px] rounded-[12px] bg-blood px-7 text-[17px] font-[650] text-white transition-opacity disabled:opacity-50 ${method.want ? "" : "flex-1"}`}>Send</button>
      </form>

      {question && (
        <>
          <div className="mt-5 flex items-center justify-between">
            <h4 className="text-[17px] text-white/65">Request</h4>
            <button type="button" onClick={() => copy(curlOf(question))} className="h-9 text-[17px] font-semibold text-accent hover:text-white">{done ? "Copied" : "Copy as curl"}</button>
          </div>
          <pre className={`${CODE} mt-1 max-h-[172px]`}>{question}</pre>
        </>
      )}

      <div className="mt-5 min-h-[300px]" aria-live="polite">
        {answer && answer.ms > 0 && (
          <dl className="grid grid-cols-2 gap-4">
            {([[<NumberFlow key="ms" value={answer.ms} suffix=" ms" locales="en-US" />, "there and back"], [answer.inside === null ? "…" : inMs(answer.inside), "inside the node"]] as const).map(([figure, name]) => (
              <div key={name} className="flex flex-col-reverse justify-end gap-1.5">
                <dt className="text-[16px] text-white/65">{name}</dt>
                <dd className="figures flex h-[1.1em] items-center text-[34px]">{figure}</dd>
              </div>
            ))}
          </dl>
        )}
        {answer?.problem ? <p role="alert" className="mt-5 text-[18px] leading-[1.5] text-accent">{answer.problem}</p> : answer && <pre className={`${CODE} mt-4 max-h-[210px]`}>{answer.text}</pre>}
        {answer && answer.heads.length > 0 && (
          <dl className="mt-4 font-mono text-[15px] leading-[1.7]">
            {answer.heads.map(([name, said]) => <div key={name} className="flex flex-wrap gap-x-2.5"><dt className="text-white/60">{name}:</dt><dd>{said}</dd></div>)}
          </dl>
        )}
      </div>
    </div>
  );
}
