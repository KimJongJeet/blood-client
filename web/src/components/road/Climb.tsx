"use client";

import { ArrowRight } from "@phosphor-icons/react";
import { AnimatePresence, motion } from "motion/react";
import Link from "next/link";
import { type CSSProperties, useEffect, useRef, useState } from "react";
import { Road } from "@/lib/climb";
import { useFeed } from "@/lib/feed";
import { count } from "@/lib/format";
import { HERE, STEPS } from "@/lib/road";
import { WAYS } from "@/lib/way";
import { Panorama } from "../Panorama";

/** From the foot of a lantern to the end of its name, for the three sizes in the wide picture. */
const NAMED = [42, 48, 54];
const percent = (part: number) => `${(part * 100).toFixed(2)}%`;
const ROUTES = [...new Set(STEPS.flatMap(({ shows }) => shows?.[0] ?? []))];

/** The numbers that show the steps, by the names of these, asked for every ten seconds while somebody looks. */
function useNumbers(): Record<string, number> {
  const [numbers, setNumbers] = useState<Record<string, number>>({});
  useEffect(() => {
    const read = () => {
      if (document.hidden) return;
      for (const route of ROUTES) {
        fetch(route)
          .then((answer) => (answer.ok ? answer.json() : {}))
          .then((found: Record<string, unknown>) => {
            const ours = STEPS.flatMap(({ name, shows }) => (shows?.[0] === route && Number(found[shows[1]]) >= 1 ? [[name, Math.floor(Number(found[shows[1]]))]] : []));
            setNumbers((now) => ({ ...now, ...Object.fromEntries(ours) }));
          })
          // The next round asks again.
          .catch(() => {});
      }
    };
    read();
    const timer = setInterval(read, 10_000);
    return () => clearInterval(timer);
  }, []);
  return numbers;
}

/** The whole page: a road with a lantern for every step. Whoever points at one reads what it is about, on a phone right
 *  under it, and one that burns leads to the thing itself. */
export function Climb() {
  const [road] = useState(() => new Road());
  const [open, setOpen] = useState(HERE);
  const [tapped, setTapped] = useState<number | null>(null);
  const { live } = useFeed();
  const numbers = useNumbers();
  const passed = useRef<number | null>(null);

  useEffect(() => void (road.calm = matchMedia("(prefers-reduced-motion: reduce), (width < 64rem)").matches), [road]);
  // A drop falls for every block that has passed, as on the front page.
  useEffect(() => {
    if (!live) return;
    if (passed.current !== null) road.drops += Math.max(live.passed - passed.current, 0);
    passed.current = live.passed;
  }, [road, live]);

  const look = (step: number | null) => {
    road.touched = step ?? -1;
    setOpen(step ?? HERE);
  };

  return (
    // The road needs a high room under the words on a phone.
    <div className="[container-type:inline-size] max-lg:[&>header>div>div:last-child]:h-[1060px] sm:max-lg:[&>header>div>div:last-child]:h-[1180px]">
      <Panorama
        title="Roadmap"
        lead="Every lantern that burns is done."
        show={road}
        high="lg:min-h-[700px]"
        over={
          <ol className="absolute inset-0">
            {STEPS.map(({ name, says, done, building, href }, i) => {
              const [far, near] = [WAYS.wide.lanterns[i], WAYS.tall.lanterns[i]];
              const place = { "--x": far.x, "--y": percent(far.y), "--tx": percent(near.x), "--ty": percent(near.y), "--named": `${NAMED[far.size]}px` } as CSSProperties;
              const looks = `absolute -top-[72px] flex h-[110px] w-[132px] items-end justify-center whitespace-nowrap lg:-left-[66px] ${near.x < 0.4 ? "-left-[54px]" : near.x > 0.6 ? "-left-[78px]" : "-left-[66px]"} text-[16px] font-semibold leading-[22px] outline-none transition-colors duration-150 lg:h-[calc(72px+var(--named))] ${done ? "text-white hover:text-accent focus-visible:text-accent" : building ? "text-accent hover:text-white focus-visible:text-white" : "text-white/70 hover:text-white focus-visible:text-white"}`;
              const hear = { onPointerEnter: (event: React.PointerEvent) => event.pointerType === "mouse" && look(i), onPointerLeave: (event: React.PointerEvent) => event.pointerType === "mouse" && look(null), onFocus: () => look(i), onBlur: () => look(null) };
              const tap = (event: React.MouseEvent) => {
                if (matchMedia("(width >= 64rem)").matches) return;
                event.preventDefault();
                setTapped(tapped === i ? null : i);
              };
              return (
                <li key={name} style={place} className="absolute left-[var(--tx)] top-[var(--ty)] lg:left-[calc(var(--x)*100cqw-500px)] lg:top-[var(--y)]">
                  {href ? <Link href={href} title={says} onClick={tap} className={looks} {...hear}>{name}</Link> : <button type="button" title={says} onClick={tap} className={looks} {...hear}>{name}</button>}
                </li>
              );
            })}
            <AnimatePresence>
              {tapped !== null && (
                <motion.li
                  key={tapped}
                  initial={{ opacity: 0, y: -8 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0 }}
                  transition={{ duration: 0.16 }}
                  style={{ top: `calc(${percent(WAYS.tall.lanterns[tapped].y)} + 48px)` }}
                  className="absolute inset-x-0 z-10 rounded-[14px] border border-white/20 bg-black p-5"
                >
                  <Said step={tapped} number={numbers[STEPS[tapped].name]} />
                  {STEPS[tapped].href && (
                    <Link href={STEPS[tapped].href} className="mt-3 inline-flex h-11 items-center gap-2 text-[17px] font-semibold text-accent">
                      Open it <ArrowRight size={18} weight="bold" />
                    </Link>
                  )}
                </motion.li>
              )}
            </AnimatePresence>
          </ol>
        }
      >
        <div aria-live="polite" className="lg:min-h-[200px]">
          <AnimatePresence mode="wait" initial={false}>
            <motion.div key={open} initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -4 }} transition={{ duration: 0.12 }}>
              <Said step={open} number={numbers[STEPS[open].name]} />
            </motion.div>
          </AnimatePresence>
        </div>
      </Panorama>
    </div>
  );
}

function Said({ step, number }: { step: number; number?: number }) {
  const { name, says, shows } = STEPS[step];
  return (
    <>
      <h2 className="font-display text-[28px] leading-[1.12] sm:text-[32px]">{name}</h2>
      <p className="mt-2 max-w-[27ch] text-pretty text-[18px] leading-[1.5] text-white/80">{says}</p>
      {shows && (
        <p className={`mt-4 flex flex-wrap items-baseline gap-x-2.5 text-[17px] text-white/65 ${number ? "" : "opacity-0"}`}>
          <span className="figures text-[30px] text-white">{count(number ?? 0)}</span> {shows[2]}
        </p>
      )}
    </>
  );
}
