"use client";

import { useState } from "react";
import { type Tone, TONES } from "@/lib/docs/tone";
import { Press } from "../../Controls";
import { Figure } from "../../Figure";

/** Who says that an account is the right one. */
const BY = {
  program: { tone: "seal", text: "The program knows its own" },
  signed: { tone: "key", text: "A signature" },
  named: { tone: "hash", text: "The pool's books name it" },
  derived: { tone: "time", text: "Worked out again" },
  token: { tone: "number", text: "The token program" },
  none: { tone: "still", text: "Nobody has to" },
} as const satisfies Record<string, { tone: Tone; text: string }>;

type Seat = readonly [name: string, by: keyof typeof BY, how: string];

const POOL: Seat = ["Pool", "program", "Owned by the program, 216 bytes, begins with the mark of a pool."];
const AUTHORITY: Seat = ["Authority", "token", "Any other address cannot sign for the vaults."];
const USER: Seat = ["You", "signed", "Has to have signed."];
const TOKENS: Seat = ["Token programs", "none", "The call goes to whichever program owns the mint."];
const named = (name: string): Seat => [name, "named", "Has to be the address in the books."];
const yours = (name: string): Seat => [name, "token", "Has to be yours, and of this mint."];

const SEATS: Record<string, readonly Seat[]> = {
  Swap: [POOL, AUTHORITY, USER, yours("What you pay from"), ["What you are paid to", "token", "Any account of this mint. It is your swap."], named("Vault that is paid"), named("Vault that pays"), named("Mint that comes in"), named("Mint that goes out"), TOKENS],
  Deposit: [POOL, AUTHORITY, USER, yours("Your A"), yours("Your B"), ["Your shares", "token", "Any account of the shares mint."], named("Vault A"), named("Vault B"), named("Mint A"), named("Mint B"), named("Shares mint"), TOKENS],
  Withdraw: [POOL, AUTHORITY, USER, ["Your A", "token", "Any account of this mint."], ["Your B", "token", "Any account of this mint."], yours("Your shares"), named("Vault A"), named("Vault B"), named("Mint A"), named("Mint B"), named("Shares mint"), TOKENS],
  Collect: [POOL, AUTHORITY, ["The house's A", "program", "Its owner has to be the house's wallet."], ["The house's B", "program", "Its owner has to be the house's wallet."], named("Vault A"), named("Vault B"), named("Mint A"), named("Mint B"), TOKENS],
  Open: [
    ["Pool", "program", "Owned by the program, 216 bytes, not a pool yet. It signs."],
    ["Authority", "derived", "Solana works it out from the pool's address."],
    ["Mint A", "program", "Of a token program, and nothing on it that could bite."],
    ["Mint B", "program", "The same, and not the same mint twice."],
    ["Vault A", "program", "Answers to the authority alone: no delegate, no other closer."],
    ["Vault B", "program", "The same."],
    ["Shares mint", "program", "Empty. Only the authority can print, nobody can freeze."],
  ],
};

/** The accounts an instruction names, each in the colour of who vouches for it. */
export function Vouchers() {
  const [shown, setShown] = useState("Swap");
  const seats = SEATS[shown];
  const kinds = [...new Set(seats.map(([, by]) => by))];
  return (
    <Figure label="The accounts of an instruction, and who makes sure that each of them is the right one">
      <div className="flex flex-wrap gap-2.5">
        {Object.keys(SEATS).map((name) => <Press key={name} on={name === shown} onClick={() => setShown(name)}>{name}</Press>)}
      </div>
      <ul className="mt-5 flex flex-wrap gap-x-6 gap-y-2.5 text-[16px] text-white/80">
        {kinds.map((by) => (
          <li key={by} className="flex items-center gap-2.5">
            <span className="size-3.5 rounded-[4px]" style={{ background: TONES[BY[by].tone].fill }} /> {BY[by].text}
          </li>
        ))}
      </ul>
      <ol className="mt-5 grid gap-1.5 md:min-h-[620px] md:content-start">
        {seats.map(([name, by, how], i) => (
          <li key={name} className="grid grid-cols-[52px_minmax(0,1fr)] overflow-hidden rounded-[11px] bg-white/[0.045]">
            <span className="grid place-items-center font-mono text-[17px] font-semibold" style={{ background: TONES[BY[by].tone].fill, color: TONES[BY[by].tone].ink }}>{i}</span>
            <span className="grid gap-x-5 px-4 py-2.5 md:grid-cols-[186px_minmax(0,1fr)] md:items-baseline">
              <span className="text-[17px] font-semibold leading-snug">{name}</span>
              <span className="text-[16.5px] leading-[1.5] text-white/70">{how}</span>
            </span>
          </li>
        ))}
      </ol>
    </Figure>
  );
}
