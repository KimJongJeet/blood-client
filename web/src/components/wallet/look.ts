// What the wallet window is made of: the frames and the keys of the swap card.

import { FIELD, KEY, LIT, RED } from "../swap/Key";

/** A part of the window, and one that has to be read before anything else. */
export const BOX = "pixel-box min-w-0 px-3.5 py-3";
export const ALARM = "pixel-box min-w-0 px-3.5 py-3 [--edge:#ff8470] [--fill:#340a14]";
/** What may be longer than the window. The frames in it stand out of their lines by two pixels. */
export const SCROLL = "min-h-0 min-w-0 flex-1 overflow-y-auto overflow-x-hidden overscroll-contain p-0.5 [scrollbar-color:#6e1021_transparent] [scrollbar-width:thin]";

/** The red key, one beside it, a small one, and one with nothing but a sign. The red one stays lit while it is at work. */
const OFF = "not-aria-busy:disabled:text-white/60 not-aria-busy:disabled:[--edge:#6e1021]! not-aria-busy:disabled:[--fill:#4d0d1a]! not-aria-busy:disabled:before:bg-[#6e1021] not-aria-busy:disabled:after:bg-[#340a14]";
export const MAIN = `${KEY} ${RED} ${OFF} h-12 min-w-0 px-2.5 text-[23px] sm:text-[25px]`;
export const SIDE = `${KEY} h-12 min-w-0 px-2.5 text-[22px] text-white/90 hover:text-white disabled:opacity-50 sm:text-[23px]`;
export const SMALL = `${KEY} h-9 min-w-0 px-2.5 text-[21px] text-white/90 hover:text-white disabled:opacity-50`;
export const SIGN = `${KEY} size-9 text-white/90 hover:text-white`;
/** One of a few, and the one that is chosen. */
export const ONE = (on: boolean) => `${KEY} h-10 min-w-0 px-1.5 text-[22px] tabular-nums disabled:opacity-50 ${on ? LIT : "text-white/90 hover:text-white"}`;

/** What an amount is typed into, and what a passcode, an address or a key is: every letter of that has to be told from the others. */
export const LINE = `${FIELD} h-12 px-3.5 font-pixel text-[26px]`;
export const LETTERS = `${FIELD} h-12 px-3.5 font-mono text-[16px] placeholder:font-pixel placeholder:text-[19px] sm:placeholder:text-[22px]`;

/** The words of the window: a heading, a sentence, and one about something that went wrong. */
export const HEAD = "font-pixel text-[25px] leading-none text-white";
export const TEXT = "whitespace-normal break-words text-[15px] leading-snug text-white/75";
export const WRONG = "whitespace-normal break-words text-[15px] leading-snug text-[#ff8470]";
/** An address, cut short. */
export const SHORT = "font-pixel text-[21px] leading-none tabular-nums";
