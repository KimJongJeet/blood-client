import { ArrowUpRight } from "@phosphor-icons/react";
import Link from "next/link";
import type { ReactNode } from "react";
import { DROP } from "@/lib/art";
import { RINGS } from "@/lib/art-verify";
import { INK } from "@/lib/pixels";
import type { Step, Value } from "@/lib/verify-page";
import { Hash } from "../explorer/Rows";
import { Pixels } from "../Pixels";

const MONO = "font-mono text-[15px] sm:text-[16px]";
/** A link seen from the side, again and again: how the chain goes on from one step to the next. */
const side = ([light, body, shade]: number[]) => `repeating-linear-gradient(transparent 0 21px, var(--color-panel) 21px 24px), linear-gradient(90deg, ${INK[light]} 3px, ${INK[body]} 3px 6px, ${INK[shade]} 6px)`;
const SIDES = { lit: side([12, 10, 7]), dark: side([6, 4, 3]) };

type Props = { address: string; steps: Step[]; honest: Step[]; seen: number; why: string };

/** The chain of the picture again, with what each link holds, whole. `seen` of them have been looked at, and `honest` is
 *  what they held before somebody lied. */
export function Links({ address, steps, honest, seen, why }: Props) {
  const states = steps.map(({ ok }, i): keyof typeof RINGS => (i >= seen || ok === null ? "dark" : ok ? "lit" : "broken"));
  const name = address.lastIndexOf("/") + 1;
  return (
    <section className="card p-5 sm:p-8 xl:order-first">
      <h2 className="font-display text-[28px] leading-[1.13]">The proof</h2>
      <ol className="mt-6">
        <Row picture={DROP} high="h-[51px]" side={SIDES[states[0] === "lit" ? "lit" : "dark"]} name="Question">
          {address ? (
            <a href={address} target="_blank" rel="noreferrer" className={`${MONO} block py-1.5 leading-[1.5] transition-colors [overflow-wrap:anywhere] hover:text-accent`}>
              {/* What was asked for stands on a line of its own if it fits there. */}
              {address.slice(0, name)}<wbr />{address.slice(name)} <ArrowUpRight size={17} weight="bold" className="inline" />
            </a>
          ) : <span className="leading-9 text-white/50">…</span>}
        </Row>
        {steps.map(({ id, name, values, differs }, i) => {
          const [state, next] = [states[i], states[i + 1]];
          const two = state === "broken" ? differs : undefined;
          const before = honest.find((step) => step.id === id)?.values ?? [];
          const lies = ({ name, text }: Value) => state === "broken" && before.some((value) => value.name === name && value.text !== text);
          return (
            <Row key={id} picture={RINGS[state]} side={next && state !== "broken" ? SIDES[next === "dark" ? "dark" : "lit"] : undefined} name={name} dim={state === "dark"} tint={state === "broken" ? "text-accent" : ""}>
              {state === "broken" && <p className="py-1.5 text-[17px] leading-6 text-accent">{why}</p>}
              <dl>
                {values.filter(({ text }) => text !== two?.should && text !== two?.is).map((value) => <Line key={`${value.name}${value.text}`} {...value} tint={lies(value) ? "text-accent" : ""} />)}
                {two && <Line name="Should be" text={two.should} />}
                {two && <Line name="Is" text={two.is} tint="text-accent" />}
              </dl>
              {id === "seal" && <p className="py-1.5 text-[16px] leading-6 text-white/60">Whose turn it was, our own node says.</p>}
            </Row>
          );
        })}
      </ol>
    </section>
  );
}

function Row({ picture, high = "h-[48px]", side, name, dim, tint = "", children }: { picture: string; high?: string; side?: string; name: string; dim?: boolean; tint?: string; children: ReactNode }) {
  return (
    <li className="grid grid-cols-[39px_minmax(0,1fr)] gap-x-4 sm:gap-x-5 last:[&>div]:min-h-0 last:[&>div]:pb-0">
      <span className="flex flex-col items-center">
        <Pixels art={picture} className={`w-[39px] shrink-0 ${high}`} />
        {side && <span className="-my-1.5 w-[9px] flex-1" style={{ background: side }} />}
      </span>
      <div className={`grid min-h-[72px] content-start gap-x-5 pb-5 transition-opacity duration-200 sm:grid-cols-[128px_minmax(0,1fr)] ${dim ? "opacity-50" : ""}`}>
        <h3 className={`py-1.5 text-[18px] font-semibold leading-6 ${tint}`}>{name}</h3>
        <div className="min-w-0">{children}</div>
      </div>
    </li>
  );
}

/** One value. What is a number or a few words needs no button that copies it. */
function Line({ name, text, href, tint = "" }: Value & { tint?: string }) {
  return (
    <div className={`gap-x-3 sm:flex ${tint}`}>
      {name && <dt className="shrink-0 text-[16px] leading-9 text-white/60 max-sm:-mb-1.5 sm:w-[84px]">{name}</dt>}
      <dd className={`min-w-0 tabular-nums ${text.length > 44 ? "sm:py-1.5" : ""}`}>
        {/[\s,]/.test(text) ? <span className={`${MONO} block py-1.5 leading-6`}>{href ? <Link href={href} prefetch={false} className="transition-colors hover:text-accent">{text}</Link> : text}</span> : <Hash value={text} href={href} />}
      </dd>
    </div>
  );
}
