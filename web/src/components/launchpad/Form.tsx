"use client";

import { Check, Copy, WarningCircle, X } from "@phosphor-icons/react";
import { type ClipboardEvent, type DragEvent, useEffect, useRef, useState } from "react";
import { usePairs } from "@/lib/launchpad";
import { calledOwn, check, type Draft, EMPTY, example, fuelOf, PICTURES, pictureWrong, type Wrong } from "@/lib/launchpad-form";
import { firstBuy, launch, OtherWallet, Unsure } from "@/lib/pad/launch";
import { type Box, Panorama as Night } from "@/lib/panorama";
import { ROCKET } from "@/lib/rocket";
import { type Stage, Stand } from "@/lib/stand";
import { useCopied } from "@/lib/use-copied";
import { usePixels } from "@/lib/use-pixels";
import { connectWallet, openWalletDialog, wallet } from "@/lib/wallet";
import { Button, ButtonLink } from "../Button";
import { Fees, PairRow } from "./Choices";
import { Fuel, More, MoreButton, Plate } from "./Fields";

const { middle, window: hole } = ROCKET;
/** The round window is so many pixels wide. */
const WIDE = hole.r * 2 + 1;
/** A circle in steps, as the canvas paints one. */
function round(r: number): string {
  const wide = r * 2 + 1;
  const steps = Array.from({ length: wide }, (_, row) => [r + 1 + Math.floor(Math.sqrt((r + 0.5) ** 2 - (row - r) ** 2)), row]).flatMap(([x, row]) => [[x, row], [x, row + 1]]);
  return `polygon(${[...steps, ...steps.map(([x, y]) => [wide - x, y]).reverse()].map(([x, y]) => `${(x / wide) * 100}% ${(y / wide) * 100}%`).join(",")})`;
}
const HOLE = round(hole.r);
/** In the end the coin stands before the moon, and leaves so much of its rim. */
const RIM = 3;
/** A place on the rocket, in parts of it. */
const on = (x: number, y: number, wide: number, high: number) => ({ left: `${(x / ROCKET.wide) * 100}%`, top: `${(y / ROCKET.high) * 100}%`, width: `${(wide / ROCKET.wide) * 100}%`, height: `${(high / ROCKET.high) * 100}%` });

/** What stands beside the rocket on a desktop, and under it on a phone. While a coin is launched there is only the rocket. */
const SIDE = "transition-opacity duration-300 xl:absolute";
const GONE = "max-xl:hidden xl:opacity-0";
const COUNT: [Stage, string][] = [["signing", "Sign"], ["sending", "On its way"], ["out", "Lift-off"]];
/** In a low window the plate and the button share one row, and the picture has more room. */
const LOW = {
  grid: "xl:[@media(max-height:699px)]:grid-cols-[minmax(0,1fr)_auto_280px]",
  halves: "xl:[@media(max-height:699px)]:grid-cols-2",
  foot: "xl:[@media(max-height:699px)]:contents",
  line: "xl:[@media(max-height:699px)]:col-span-full xl:[@media(max-height:699px)]:mt-0",
};
const TALL = "h-[58px] xl:[@media(max-height:699px)]:h-[74px]";
/** How long the last word of the countdown stands before the way to the coin is open. */
const AWAY_MS = 1800;

/** The launch form is the launch pad itself: the picture goes into the rocket's window, the names onto its plate, and the
 *  first buy into its tank. Signing is the countdown. */
export function Form({ open, onClose }: { open: boolean; onClose: () => void }) {
  const box = useRef<HTMLDialogElement>(null);
  const [stand] = useState(() => new Stand());
  const [filled, setDraft] = useState(EMPTY);
  const [more, setMore] = useState(false);
  const [refused, setWrong] = useState<(Wrong & { wallet?: string | null }) | null>(null);
  const [stage, setStage] = useState<Stage>("open");
  const [coin, setCoin] = useState<string | null>(null);
  const [face, setFace] = useState<string | null>(null);
  const { address } = wallet.use();
  // A wallet that cannot sign this launch is in the way only as long as it is the chosen one.
  const wrong = refused?.wallet && refused.wallet !== address ? null : refused;
  // The list knows the numbers of a pair as they are now.
  const pairs = usePairs();
  const draft = { ...filled, pair: pairs.find(({ mint }) => mint === filled.pair.mint) ?? filled.pair };
  const part = firstBuy(Number(draft.sol) || 0, draft.pair.mint);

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
  stand.fees = draft.fees;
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
    }
    if (coin) {
      setCoin(null);
      setWrong(null);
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
      if (error instanceof Unsure) setCoin(error.mint);
      setWrong({ why: error instanceof Error ? error.message : "The coin could not be launched.", wallet: error instanceof OtherWallet ? wallet.get().address : null });
    }
  };

  const drop = (event: DragEvent) => {
    event.preventDefault();
    take(event.dataTransfer.files[0]);
  };
  const paste = (event: ClipboardEvent) => {
    if (event.clipboardData.files.length) take(event.clipboardData.files[0]);
  };
  const still = stage !== "open";
  const fields = { draft, change, wrong: wrong?.at, still };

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
      className="m-auto max-h-[94dvh] w-[min(1250px,calc(100vw-24px))] translate-y-4 overflow-hidden rounded-[22px] border border-white/15 bg-black text-bone opacity-0 shadow-[0_40px_120px_rgba(0,0,0,0.9)] outline-none transition-[opacity,translate,display,overlay] transition-discrete duration-250 ease-out focus:outline-none focus-visible:outline-none backdrop:bg-black/70 backdrop:backdrop-blur-[3px] open:translate-y-0 open:opacity-100 max-xl:max-w-[720px] max-sm:mb-0 max-sm:w-full max-sm:max-w-none max-sm:rounded-b-none max-sm:border-x-0 max-sm:border-b-0 xl:h-[min(800px,94dvh)] starting:open:translate-y-6 starting:open:opacity-0"
    >
      {open && (
        <div className="relative flex max-h-[94dvh] scroll-pb-[160px] flex-col overflow-y-auto overscroll-contain xl:h-full">
          <Scene stand={stand} face={face} busy={still} risen={stage === "out" && coin !== null} title={stage === "out" ? `${calledOwn(draft.symbol, "Your coin")} is out` : "Launch a coin"} onPicture={take} />
          <button type="button" onClick={close} aria-label="Close" className="absolute right-4 top-6 grid size-11 place-items-center rounded-full border border-white/25 bg-black/70 text-white/85 transition-colors hover:bg-blood hover:text-white">
            <X size={20} weight="bold" />
          </button>
          <div className={`-mt-2.5 grid gap-x-2.5 gap-y-5 px-4 xl:grid-cols-[minmax(0,1fr)_auto] xl:gap-y-3 xl:px-7 xl:pb-5 ${still ? LOW.halves : LOW.grid}`}>
            <Plate {...fields} />
            <div data-side inert={still} className={`${SIDE} grid gap-5 xl:left-7 xl:top-[86px] xl:w-[312px] xl:gap-3.5 ${still ? GONE : ""}`}>
              <PairRow {...fields} />
              <Fuel {...fields} part={part} />
            </div>
            <div data-side inert={still || more} className={`${SIDE} xl:right-7 xl:top-[34px] xl:w-[517px] ${still ? GONE : more ? "xl:opacity-0" : ""}`}>
              <Fees {...fields} face={face} />
            </div>
            {!still && <MoreButton open={more} onToggle={() => setMore(!more)} />}
            {more && !still && <div className={`${SIDE} xl:right-7 xl:top-[80px] xl:w-[517px]`}><More {...fields} /></div>}
            <div className={`z-10 bg-black max-xl:sticky max-xl:bottom-0 max-xl:-mx-4 max-xl:px-4 max-xl:pb-3 max-xl:pt-2.5 max-xl:shadow-[0_-14px_18px_-2px_#000] xl:col-span-2 ${LOW.foot}`}>
              {coin ? (
                <ButtonLink href={`/screener/${coin}`} className={`${TALL} w-full rounded-[13px] text-[20px]`}>Open the coin</ButtonLink>
              ) : stage !== "open" ? (
                <Countdown stage={stage} />
              ) : wrong?.wallet ? (
                <Button onClick={() => openWalletDialog("instant")} className={`${TALL} w-full rounded-[13px] text-[20px]`}>Open the Instant Wallet</Button>
              ) : (
                <Button onClick={() => void go()} className={`${TALL} w-full rounded-[13px] text-[20px]`}>Launch</Button>
              )}
              <p aria-live="polite" className={`mt-2 flex min-h-[48px] items-center justify-center gap-2 text-center text-[16px] leading-[1.5] text-white/75 sm:min-h-[24px] ${LOW.line}`}>
                {wrong ? <span className="flex items-center gap-2 text-white"><WarningCircle size={20} weight="fill" className="shrink-0 text-accent" />{wrong.why}</span> : coin ? <Address mint={coin} /> : example(draft)}
              </p>
            </div>
          </div>
        </div>
      )}
    </dialog>
  );
}

type Shown = { stand: Stand; face: string | null; busy: boolean; risen: boolean; title: string; onPicture: (picture: File | undefined) => void };

/** The pad. `risen` puts the coin before the moon. */
function Scene({ stand, face, busy, risen, title, onPicture }: Shown) {
  const frame = useRef<HTMLDivElement>(null);
  const words = useRef<HTMLHeadingElement>(null);
  const hull = useRef<HTMLLabelElement>(null);
  const disc = useRef<HTMLSpanElement>(null);
  const [night] = useState(() => new Night());
  const canvas = usePixels(() => Math.min(Math.max(Math.floor((frame.current?.clientHeight ?? 0) / 93), 3), 6), 20, (field, seconds, size) => {
    if (!frame.current || !hull.current || !disc.current) return;
    if (!night.fits(field, stand)) {
      const panel = frame.current.getBoundingClientRect();
      const box = (element: Element): Box => {
        const { left, top, right, bottom } = element.getBoundingClientRect();
        return { left: Math.round((left - panel.left) / size), top: Math.round((top - panel.top) / size), right: Math.round((right - panel.left) / size), bottom: Math.round((bottom - panel.top) / size) };
      };
      const phone = matchMedia("(width < 80rem)").matches;
      const all = box(frame.current);
      const [buy, fees] = ["first-buy", "fees-go"].map((id) => document.getElementById(id)!);
      [stand.pump, stand.words] = phone ? [null, null] : [buy.parentElement!, buy.parentElement!.previousElementSibling!].map(box);
      // The rocket stands between what is chosen on its left and on its right.
      const room = phone ? all : { ...all, left: box(buy.closest(`[data-side]`)!).right, right: box(fees.closest(`[data-side]`)!).left };
      night.build(field, stand, { words: box(words.current!), also: phone ? undefined : box(fees), room, phone });
      Object.assign(hull.current.style, { width: `${ROCKET.wide * size}px`, height: `${ROCKET.high * size}px` });
      const { x, y } = stand.moon;
      const r = stand.moon.r - RIM;
      Object.assign(disc.current.style, { left: `${(x - r) * size}px`, top: `${(y - r) * size}px`, width: `${(r * 2 + 1) * size}px`, height: `${(r * 2 + 1) * size}px`, clipPath: round(r) });
    }
    night.paint(field, seconds, stand);
    const { at, off } = stand;
    hull.current.style.transform = `translate(${(at.x + off.x) * size}px, ${(at.y + Math.round(off.y)) * size}px)`;
  });
  return (
    <div ref={frame} className="relative h-[372px] shrink-0 overflow-hidden xl:h-auto xl:min-h-[391px] xl:flex-1">
      <canvas ref={canvas} aria-hidden className="absolute left-0 top-0 [image-rendering:pixelated]" />
      <span ref={disc} aria-hidden className={`absolute bg-black transition-opacity duration-700 [transition-timing-function:steps(7)] ${risen ? "" : "opacity-0"}`}>{face && <img src={face} alt="" className="size-full object-cover" />}</span>
      <h2 ref={words} className="absolute left-4 top-8 font-display text-[25px] leading-[1.1] sm:text-[30px] xl:left-7">{title}</h2>
      <label ref={hull} className={`group/hull absolute left-0 top-0 ${busy ? "" : "cursor-pointer"}`}>
        <input type="file" name="picture" accept={PICTURES.join()} disabled={busy} onChange={(event) => { onPicture(event.target.files?.[0]); event.target.value = ""; }} className="peer sr-only" aria-label="Picture" />
        {!face && <span aria-hidden style={on(middle - 11, hole.y - hole.r - 9, 21, 7)} className="absolute grid place-items-center text-[15px] font-semibold leading-none text-white">Picture</span>}
        <span aria-hidden style={{ ...on(middle - hole.r, hole.y - hole.r, WIDE, WIDE), clipPath: HOLE }} className="absolute block transition-[filter] duration-200 group-hover/hull:brightness-125">
          {face && <img src={face} alt="" className="size-full bg-black object-cover" />}
        </span>
        <span aria-hidden style={on(middle - hole.r - 2, hole.y - hole.r - 2, WIDE + 4, WIDE + 4)} className="absolute rounded-full outline-offset-2 outline-accent peer-focus-visible:outline-2" />
      </label>
    </div>
  );
}

/** The address of the new coin, which everybody needs at once. */
function Address({ mint }: { mint: string }) {
  const [done, copy] = useCopied();
  const Sign = done ? Check : Copy;
  return (
    <button type="button" onClick={() => copy(mint)} aria-label={`Copy the address ${mint}`} className="flex h-11 min-w-0 items-center gap-2.5 font-semibold text-white transition-colors hover:text-accent xl:h-6">
      <span className="min-w-0 truncate">{mint}</span>
      <Sign size={20} weight="bold" className={`shrink-0 ${done ? "text-accent" : ""}`} />
    </button>
  );
}

/** Three, two, one: the wallet signs, the coin is on its way, and it is out. */
function Countdown({ stage }: { stage: Stage }) {
  const now = COUNT.findIndex(([name]) => name === stage);
  return (
    <ol className={`grid grid-cols-3 gap-2.5 ${TALL}`}>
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
