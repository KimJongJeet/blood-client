"use client";

import { X } from "@phosphor-icons/react";
import { useEffect, useRef } from "react";
import { CROSS } from "@/lib/glyphs";
import { Pixels } from "./Pixels";
import { KEY, WORDS } from "./swap/Key";
import { Lacquer } from "./swap/Lacquer";

type Props = { open: boolean; onClose: () => void; title: string; children: React.ReactNode };

/** What lies over the page. On a phone it stands on the lower edge. */
function Over({ open, onClose, title, className, children }: Props & { className: string }) {
  const box = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const at = box.current;
    if (!at || open === at.open) return;
    if (!open) return at.close();
    at.showModal();
    // With a keyboard one can type at once. On a phone the field would call up letters over the list below it.
    const field = matchMedia("(pointer: fine)").matches ? at.querySelector<HTMLElement>("[data-first]") : null;
    (field ?? at).focus({ preventScroll: true });
  }, [open]);

  return (
    <dialog
      ref={box}
      tabIndex={-1}
      aria-label={title}
      onClose={onClose}
      onClick={(event) => event.target === event.currentTarget && onClose()}
      className={`m-auto translate-y-4 overflow-hidden text-bone opacity-0 outline-none transition-[opacity,translate,display,overlay] transition-discrete duration-250 ease-out focus:outline-none focus-visible:outline-none backdrop:bg-black/70 backdrop:backdrop-blur-[3px] open:translate-y-0 open:opacity-100 max-sm:mb-0 max-sm:w-full max-sm:max-w-none starting:open:translate-y-6 starting:open:opacity-0 ${className}`}
    >
      {open && children}
    </dialog>
  );
}

/** A window over the page. Blood runs off its upper edge. */
export function Window({ children, ...props }: Props) {
  return (
    <Over {...props} className="max-h-[min(720px,86dvh)] w-[min(440px,calc(100vw-24px))] rounded-[22px] border border-white/15 bg-panel shadow-[0_40px_120px_rgba(0,0,0,0.9)] max-sm:rounded-b-none max-sm:border-x-0 max-sm:border-b-0">
      <span aria-hidden className="pointer-events-none absolute inset-x-0 top-0 h-1.5 bg-blood" />
      <span aria-hidden className="runs pointer-events-none absolute inset-x-0 top-1.5" />
      <div className="flex max-h-[min(718px,86dvh)] flex-col px-4 pb-4 pt-9 sm:px-6 sm:pb-6">
        <div className="flex items-center justify-between gap-4">
          <h2 className="font-display text-[27px] leading-[1.13]">{props.title}</h2>
          <button type="button" onClick={props.onClose} aria-label="Close" className="grid size-11 shrink-0 place-items-center rounded-full border border-white/15 text-white/80 transition-colors hover:bg-blood hover:text-white">
            <X size={20} weight="bold" />
          </button>
        </div>
        {children}
      </div>
    </Over>
  );
}

/** One that came out of the swap card: the same black cabinet, with its title and its keys in pixels. */
export function PixelWindow({ children, ...props }: Props) {
  const [name, close] = [useRef<HTMLHeadingElement>(null), useRef<HTMLButtonElement>(null)];
  return (
    <Over {...props} className="max-h-[min(860px,94dvh)] w-[min(459px,calc(100vw-16px))] bg-transparent">
      <div className="relative isolate flex max-h-[min(860px,94dvh)] flex-col p-[15px] sm:p-[21px]">
        <Lacquer title={props.title} name={name} close={close} />
        <div className="flex h-[42px] shrink-0 items-center justify-between pl-3 sm:pl-1.5">
          <h2 ref={name} className={`${WORDS} text-[33px] sm:text-[38px]`}>{props.title}</h2>
          <button ref={close} type="button" onClick={props.onClose} aria-label="Close" className={`${KEY} size-10`}>
            <Pixels art={CROSS} className="size-[22px]" />
          </button>
        </div>
        {children}
      </div>
    </Over>
  );
}
