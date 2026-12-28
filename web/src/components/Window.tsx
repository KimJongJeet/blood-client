"use client";

import { X } from "@phosphor-icons/react";
import { useEffect, useRef } from "react";


/** A window over the page. On a phone it stands on the lower edge. Blood runs off its upper one. */
export function Window({ open, onClose, title, children }: { open: boolean; onClose: () => void; title: string; children: React.ReactNode }) {
  const box = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const at = box.current;
    if (open && !at?.open) {
      at?.showModal();
      at?.focus({ preventScroll: true });
    }
    if (!open && at?.open) at.close();
  }, [open]);

  return (
    <dialog
      ref={box}
      tabIndex={-1}
      aria-label={title}
      onClose={onClose}
      onClick={(event) => event.target === event.currentTarget && onClose()}
      className="m-auto max-h-[min(720px,86dvh)] w-[min(440px,calc(100vw-24px))] translate-y-4 overflow-hidden rounded-[22px] border border-white/15 bg-panel text-bone opacity-0 shadow-[0_40px_120px_rgba(0,0,0,0.9)] outline-none transition-[opacity,translate,display,overlay] transition-discrete duration-250 ease-out focus:outline-none focus-visible:outline-none backdrop:bg-black/70 backdrop:backdrop-blur-[3px] open:translate-y-0 open:opacity-100 max-sm:mb-0 max-sm:w-full max-sm:max-w-none max-sm:rounded-b-none max-sm:border-x-0 max-sm:border-b-0 starting:open:translate-y-6 starting:open:opacity-0"
    >
      <span aria-hidden className="pointer-events-none absolute inset-x-0 top-0 h-1.5 bg-blood" />
      <span aria-hidden className="runs pointer-events-none absolute inset-x-0 top-1.5" />
      {open && (
        <div className="flex max-h-[min(718px,86dvh)] flex-col px-4 pb-4 pt-9 sm:px-6 sm:pb-6">
          <div className="flex items-center justify-between gap-4">
            <h2 className="font-display text-[27px] leading-[1.13]">{title}</h2>
            <button type="button" onClick={onClose} aria-label="Close" className="grid size-11 shrink-0 place-items-center rounded-full border border-white/15 text-white/80 transition-colors hover:bg-blood hover:text-white">
              <X size={20} weight="bold" />
            </button>
          </div>
          {children}
        </div>
      )}
    </dialog>
  );
}
