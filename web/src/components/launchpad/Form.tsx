"use client";

import { WarningCircle, X } from "@phosphor-icons/react";
import { type ClipboardEvent, type DragEvent, useEffect, useRef, useState } from "react";
import { check, type Draft, EMPTY, fuelOf, PICTURES, pictureWrong, type Wrong } from "@/lib/launchpad-form";
import { firstBuy, launch } from "@/lib/pad/launch";
import { type Box, Panorama as Night } from "@/lib/panorama";
import { ROCKET } from "@/lib/rocket";
import { type Stage, Stand } from "@/lib/stand";
import { usePixels } from "@/lib/use-pixels";
import { connectWallet } from "@/lib/wallet";
import { Button, ButtonLink } from "../Button";
import { Fuel, More, Plate } from "./Fields";

const { middle, window: hole } = ROCKET;
/** The round window is so many pixels wide, and cut out in steps as the canvas paints it. */
const WIDE = hole.r * 2 + 1;
const steps = Array.from({ length: WIDE }, (_, row) => [hole.r + 1 + Math.floor(Math.sqrt((hole.r + 0.5) ** 2 - (row - hole.r) ** 2)), row]).flatMap(([x, row]) => [[x, row], [x, row + 1]]);
const ROUND = `polygon(${[...steps, ...steps.map(([x, y]) => [WIDE - x, y]).reverse()].map(([x, y]) => `${(x / WIDE) * 100}% ${(y / WIDE) * 100}%`).join(",")})`;
/** A place on the rocket, in parts of it. */
const on = (x: number, y: number, wide: number, high: number) => ({ left: `${(x / ROCKET.wide) * 100}%`, top: `${(y / ROCKET.high) * 100}%`, width: `${(wide / ROCKET.wide) * 100}%`, height: `${(high / ROCKET.high) * 100}%` });

const COUNT: [Stage, string][] = [["signing", "Sign"], ["sending", "On its way"], ["out", "Lift-off"]];
/** How long the last word of the countdown stands before the way to the coin is open. */
const AWAY_MS = 1800;

/** The launch form is the launch pad itself: the picture goes into the rocket's window, the names onto its plate, and the
 *  first buy into its tank. Signing is the countdown. */
export function Form({ open, onClose }: { open: boolean; onClose: () => void }) {
  const box = useRef<HTMLDialogElement>(null);
  const [stand] = useState(() => new Stand());
  const [draft, setDraft] = useState(EMPTY);
  const [more, setMore] = useState(false);
  const [wrong, setWrong] = useState<Wrong | null>(null);
  const [stage, setStage] = useState<Stage>("open");
  const [coin, setCoin] = useState<string | null>(null);
  const [face, setFace] = useState<string | null>(null);
  const part = firstBuy(Number(draft.sol) || 0);

  useEffect(() => {
    const at = box.current;
    if (open && !at?.open) {
      at?.showModal();
      at?.focus({ preventScroll: true });
    }
    if (!open && at?.open) at.close();
  }, [open]);
  useEffect(() => {
    if (!draft.picture) return setFace(null);
    const url = URL.createObjectURL(draft.picture);
    setFace(url);
    return () => URL.revokeObjectURL(url);
  }, [draft.picture]);
  useEffect(() => stand.turn(stage), [stand, stage]);
  stand.fuel = fuelOf(part);
  stand.worn = face !== null;

  const change = (some: Partial<Draft>) => {
    setDraft((now) => ({ ...now, ...some }));
    setWrong(null);
  };
  const take = (picture: File | undefined) => {
    if (!picture || stage !== "open") return;
    const no = pictureWrong(picture);
    if (no) setWrong(no);
    else change({ picture });
  };
  const close = () => {
    // The next coin begins with an empty pad. One that is not out yet stays as it is.
    if (stage === "out") {
      setDraft(EMPTY);
      setMore(false);
      setStage("open");
      setCoin(null);
    }
    onClose();
  };
  const go = async () => {
    const form = check(draft);
    if ("why" in form) {
      setWrong(form);
      if (["website", "x", "telegram"].includes(form.at!)) setMore(true);
      requestAnimationFrame(() => box.current?.querySelector<HTMLElement>(`[name="${form.at}"]`)?.focus());
      return;
    }
    if (!(await connectWallet())) return;
    setWrong(null);
    setStage("signing");
    try {
      const { mint } = await launch(form, setStage);
      setStage("out");
      setTimeout(() => setCoin(mint), AWAY_MS);
    } catch (error) {
      setStage("open");
      setWrong({ why: error instanceof Error ? error.message : "The coin could not be launched." });
    }
  };

  const drop = (event: DragEvent) => {
    event.preventDefault();
    take(event.dataTransfer.files[0]);
  };
  const paste = (event: ClipboardEvent) => {
    if (event.clipboardData.files.length) take(event.clipboardData.files[0]);
  };
  const fields = { draft, change, wrong: wrong?.at, still: stage !== "open" };

  return (
    <dialog
      ref={box}
      tabIndex={-1}
      aria-label="Launch a coin"
      onClose={close}
      onClick={(event) => event.target === event.currentTarget && close()}
      onDragOver={(event) => event.preventDefault()}
      onDrop={drop}
      onPaste={paste}
      className="m-auto max-h-[94dvh] w-[min(960px,calc(100vw-24px))] translate-y-4 overflow-hidden rounded-[22px] border border-white/15 bg-black text-bone opacity-0 shadow-[0_40px_120px_rgba(0,0,0,0.9)] outline-none transition-[opacity,translate,display,overlay] transition-discrete duration-250 ease-out focus:outline-none focus-visible:outline-none backdrop:bg-black/70 backdrop:backdrop-blur-[3px] open:translate-y-0 open:opacity-100 max-lg:mb-0 max-lg:w-full max-lg:max-w-none max-lg:rounded-b-none max-lg:border-x-0 max-lg:border-b-0 lg:h-[min(800px,94dvh)] starting:open:translate-y-6 starting:open:opacity-0"
    >
      {open && (
        <div className="flex max-h-[94dvh] flex-col overflow-y-auto overscroll-contain lg:h-full">
          <Scene stand={stand} face={face} busy={stage !== "open"} title={stage === "out" ? `$${draft.symbol} is out` : "Launch a coin"} onPicture={take} />
          <button type="button" onClick={close} aria-label="Close" className="absolute right-4 top-6 grid size-11 place-items-center rounded-full border border-white/25 bg-black/70 text-white/85 transition-colors hover:bg-blood hover:text-white">
            <X size={20} weight="bold" />
          </button>
          <div className="relative -mt-2.5 px-4 pb-4 lg:px-7 lg:pb-5">
            <Plate {...fields} />
            <Fuel {...fields} part={part} />
            <More {...fields} open={more} onToggle={() => setMore(!more)} />
            <div className="mt-4 lg:mt-3">
              {coin ? (
                <ButtonLink href={`/screener/${coin}`} className="h-[58px] w-full rounded-[13px] text-[20px]">Open the coin</ButtonLink>
              ) : stage === "open" ? (
                <Button onClick={() => void go()} className="h-[58px] w-full rounded-[13px] text-[20px]">Launch</Button>
              ) : (
                <Countdown stage={stage} />
              )}
            </div>
            <p aria-live="polite" className="mt-2.5 flex min-h-[24px] items-center justify-center gap-2 text-center text-[16px] leading-[1.5] text-white/75">
              {wrong ? <span className="flex items-center gap-2 text-white"><WarningCircle size={20} weight="fill" className="shrink-0 text-accent" />{wrong.why}</span> : "1% of every trade: 80% to you, 20% to Blood Client."}
            </p>
          </div>
        </div>
      )}
    </dialog>
  );
}

function Scene({ stand, face, busy, title, onPicture }: { stand: Stand; face: string | null; busy: boolean; title: string; onPicture: (picture: File | undefined) => void }) {
  const frame = useRef<HTMLDivElement>(null);
  const words = useRef<HTMLHeadingElement>(null);
  const hull = useRef<HTMLLabelElement>(null);
  const [night] = useState(() => new Night());
  const canvas = usePixels(() => Math.min(Math.max(Math.floor((frame.current?.clientHeight ?? 0) / 93), 3), 6), 20, (field, seconds, size) => {
    if (!frame.current || !hull.current) return;
    if (!night.fits(field, stand)) {
      const panel = frame.current.getBoundingClientRect();
      const box = (element: Element): Box => {
        const { left, top, right, bottom } = element.getBoundingClientRect();
        return { left: Math.round((left - panel.left) / size), top: Math.round((top - panel.top) / size), right: Math.round((right - panel.left) / size), bottom: Math.round((bottom - panel.top) / size) };
      };
      const phone = matchMedia("(width < 64rem)").matches;
      stand.pump = phone ? null : box(document.getElementById("first-buy")!.parentElement!);
      night.build(field, stand, { words: box(words.current!), room: box(frame.current), phone });
      Object.assign(hull.current.style, { width: `${ROCKET.wide * size}px`, height: `${ROCKET.high * size}px` });
    }
    night.paint(field, seconds, stand);
    const { at, off } = stand;
    hull.current.style.transform = `translate(${(at.x + off.x) * size}px, ${(at.y + Math.round(off.y)) * size}px)`;
  });
  return (
    <div ref={frame} className="relative h-[372px] shrink-0 overflow-hidden lg:h-auto lg:min-h-0 lg:flex-1">
      <canvas ref={canvas} aria-hidden className="absolute left-0 top-0 [image-rendering:pixelated]" />
      <h2 ref={words} className="absolute left-4 top-8 font-display text-[25px] leading-[1.1] sm:text-[30px] lg:left-7">{title}</h2>
      <label ref={hull} className={`group/hull absolute left-0 top-0 ${busy ? "" : "cursor-pointer"}`}>
        <input type="file" name="picture" accept={PICTURES.join()} disabled={busy} onChange={(event) => { onPicture(event.target.files?.[0]); event.target.value = ""; }} className="peer sr-only" aria-label="Picture" />
        {!face && <span aria-hidden style={on(middle - 11, hole.y - hole.r - 9, 21, 7)} className="absolute grid place-items-center text-[15px] font-semibold leading-none text-white">Picture</span>}
        <span aria-hidden style={{ ...on(middle - hole.r, hole.y - hole.r, WIDE, WIDE), clipPath: ROUND }} className="absolute block transition-[filter] duration-200 group-hover/hull:brightness-125">
          {face && <img src={face} alt="" className="size-full bg-black object-cover" />}
        </span>
        <span aria-hidden style={on(middle - hole.r - 2, hole.y - hole.r - 2, WIDE + 4, WIDE + 4)} className="absolute rounded-full outline-offset-2 outline-accent peer-focus-visible:outline-2" />
      </label>
    </div>
  );
}

/** Three, two, one: the wallet signs, the coin is on its way, and it is out. */
function Countdown({ stage }: { stage: Stage }) {
  const now = COUNT.findIndex(([name]) => name === stage);
  return (
    <ol className="grid h-[58px] grid-cols-3 gap-2.5">
      {COUNT.map(([name, word], i) => (
        <li key={name} aria-current={i === now ? "step" : undefined} className={`pixel-box relative isolate flex items-center justify-center gap-x-2.5 overflow-hidden text-[15px] font-semibold max-sm:flex-col sm:text-[18px] ${i > now ? "text-white/60" : "[--edge:#ff8470]"}`}>
          <span aria-hidden className={`absolute inset-0 -z-10 origin-bottom bg-blood transition-transform duration-500 ease-out ${i > now ? "scale-y-0" : ""} ${i === now && name !== "out" ? "animate-pulse" : ""}`} />
          <span className="font-pixel text-[20px] leading-none sm:text-[24px]">{COUNT.length - i}</span>
          {word}
        </li>
      ))}
    </ol>
  );
}
