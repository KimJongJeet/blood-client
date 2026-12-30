"use client";

import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { CROSS } from "@/lib/glyphs";
import { Pixels } from "../Pixels";
import { WORDS } from "./Key";

/** A hatch that comes down over the tanks, with what can be set behind it. Nothing else on the card moves for it. */
export function Hatch({ name, open, onClose, children }: { name: string; open: boolean; onClose: () => void; children: React.ReactNode }) {
  const calm = useReducedMotion();
  return (
    <AnimatePresence initial={false}>
      {open && (
        <motion.section
          key={name}
          aria-label={name}
          initial={{ clipPath: "inset(-4px -4px 100% -4px)" }}
          animate={{ clipPath: "inset(-4px -4px -4px -4px)" }}
          exit={{ clipPath: "inset(-4px -4px 100% -4px)" }}
          transition={{ duration: calm ? 0 : 0.24, ease: [0.16, 1, 0.3, 1] }}
          onKeyDown={(event) => event.key === "Escape" && onClose()}
          className="pixel-box absolute inset-0 z-20 flex flex-col [--edge:#bf1c2b]"
        >
          <header className="flex items-center justify-between pl-4 pr-1.5 pt-1.5">
            <h3 className={`${WORDS} text-[28px]`}>{name}</h3>
            <button type="button" onClick={onClose} aria-label="Close" className="grid size-11 place-items-center opacity-80 hover:opacity-100">
              <Pixels art={CROSS} className="size-[22px]" />
            </button>
          </header>
          <div className="grid min-h-0 flex-1 content-start gap-4 overflow-y-auto px-4 pb-4 pt-1.5 [scrollbar-color:#6e1021_transparent] [scrollbar-width:thin]">{children}</div>
        </motion.section>
      )}
    </AnimatePresence>
  );
}
