"use client";

import { Plus } from "@phosphor-icons/react";
import { type ReactNode, useState } from "react";
import { DROP } from "@/lib/art";
import { BURN, CHOSEN, FREE, HOLDERS, YOU } from "@/lib/art-launchpad";
import { usePairs } from "@/lib/launchpad";
import { BLOOD, called, calledOwn, type Coin, type Draft, type Fees as Who, meaning, SELF } from "@/lib/launchpad-form";
import { dollars } from "@/lib/money";
import { findPair } from "@/lib/pad/pairs";
import { pumpCoin } from "@/lib/quote";
import { SOL_MINT } from "@/lib/token";
import { Pixels } from "../Pixels";
import { TokenFace } from "../trade/TokenPicker";
import { Another } from "./Another";

type Choice = { draft: Draft; change: (more: Partial<Draft>) => void };

/** So many coins stand in the row. The others are found by their name. */
const ROW = 5;
const TITLE = "text-[17px] font-semibold leading-[1.4]";
const FOCUS = "outline-accent has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2";

async function onPump(coin: Coin): Promise<Coin> {
  if (!(await pumpCoin(coin.mint))) throw new Error(`${coin.symbol} is not on pump.fun.`);
  return coin;
}

/** What people pay for the coin with. */
export function PairRow({ draft: { pair }, change }: Choice) {
  const [other, setOther] = useState(false);
  const all = usePairs();
  const known = all.slice(0, ROW);
  const row = known.some(({ mint }) => mint === pair.mint) ? known : [...known.slice(0, ROW - 1), pair];
  return (
    <fieldset data-finding={other || undefined} className="peer min-w-0">
      <legend className={TITLE}>Paired with {called(pair)}</legend>
      <div className="mt-2 min-h-11">
        {other ? (
          <Another allowed={async ({ mint }) => all.find((coin) => coin.mint === mint) ?? findPair(mint)} first={all} onPick={(coin) => (change({ pair: coin }), setOther(false))} onClose={() => setOther(false)} />
        ) : (
          <div className="flex gap-2">
            {row.map((coin) => {
              const on = coin.mint === pair.mint;
              return (
                <label key={coin.mint} title={called(coin)} className={`cursor-pointer rounded-full outline-offset-2 outline-accent transition-opacity hover:opacity-100 has-[:focus-visible]:outline-[3px] ${on ? "outline-[3px]" : "opacity-65"}`}>
                  <input type="radio" name="pair" checked={on} onChange={() => change({ pair: coin })} aria-label={called(coin)} className="sr-only" />
                  <TokenFace token={coin} className="size-11 border border-white/20 text-[19px]" />
                </label>
              );
            })}
            {/* The list comes a moment later, and nothing moves when it does. */}
            {Array.from({ length: ROW - row.length }, (_, i) => <span key={i} aria-hidden className="size-11 rounded-full border border-white/10" />)}
            <button type="button" onClick={() => setOther(true)} aria-label="Another coin" title="Another coin" className="grid size-11 place-items-center rounded-full border border-white/35 bg-black/70 text-white transition-colors hover:border-accent hover:bg-[#2b070c]"><Plus size={20} weight="bold" /></button>
          </div>
        )}
      </div>
      <p className="mt-2 text-[16px] leading-[1.4] text-white/80">
        People buy it with {called(pair)}{pair.mint === SOL_MINT ? "" : " or SOL"}.
        <span className="block min-h-[22px]">{pair.start !== null && pair.bond !== null && <>Starts at {dollars(pair.start)}, bonds at {dollars(pair.bond)}.</>}</span>
      </p>
    </fieldset>
  );
}

const WHO: [who: Who, title: string, art: string][] = [["creator", "To you", YOU], ["holders", "To holders", HOLDERS], ["burn", "Buy and burn", BURN]];

/** Where the fees go that are not ours. Only whoever burns is asked which coin, inside that choice. */
export function Fees({ draft, change, face }: Choice & { face: string | null }) {
  const { fees, pair } = draft;
  return (
    <fieldset className="min-w-0">
      <legend id="fees-go" className="text-[18px] font-semibold leading-[1.35]">Where do the trading fees go?</legend>
      <div className="mt-2.5 grid gap-2.5 xl:mt-4">
        {WHO.map(([who, title, art]) => {
          const on = fees === who;
          return (
            <div key={who} className={`pixel-box ${FOCUS} ${on ? "[--edge:#ffb49d] [--fill:#26090f]" : "hover:[--edge:#951627]"}`}>
              <label className="flex cursor-pointer items-center gap-3 px-3 py-2">
                <input type="radio" name="fees" checked={on} onChange={() => change({ fees: who })} className="sr-only" />
                <Pixels art={art} className="h-10 w-[60px] shrink-0" />
                <span className="min-w-0 flex-1">
                  <span className="block text-[17px] font-semibold leading-[1.3]">{title}</span>
                  <span className="block text-[15px] leading-[1.3] text-white/80">{meaning(who, pair)}</span>
                </span>
                <Pixels art={on ? CHOSEN : FREE} className="size-[27px] shrink-0" />
              </label>
              {who === "holders" && on && <p className="px-3 pb-3 text-[15px] leading-[1.4] text-white/80">Paid by share. Pools, locks and multisig wallets get none.</p>}
              {who === "burn" && on && <Burned draft={draft} change={change} face={face} />}
            </div>
          );
        })}
      </div>
    </fieldset>
  );
}

/** Which coin is bought and burned. */
function Burned({ draft: { burn, symbol, pair }, change, face }: Choice & { face: string | null }) {
  const [other, setOther] = useState(false);
  // The pair may be a coin of pump.fun as well, and then it is the first one that comes to mind. SOL, dollars and shares are not.
  const listed = usePairs().some(({ mint }) => mint === pair.mint);
  const near = pair.mint !== BLOOD.mint && (!listed || pair.mint.endsWith("pump")) ? [pair] : [];
  const own = burn !== SELF && burn.mint !== BLOOD.mint ? burn : null;
  const mine = <span aria-hidden className="grid size-7 shrink-0 place-items-center overflow-hidden rounded-full bg-black">{face ? <img src={face} alt="" className="size-full object-cover" /> : <Pixels art={DROP} className="h-[17px]" />}</span>;
  return (
    <fieldset className="min-w-0 px-3 pb-3">
      <legend className="pt-1.5 text-[16px] font-semibold leading-[1.4]">Which coin should be burned?</legend>
      <div className="mt-2 min-h-10">
        {other ? (
          <Another allowed={onPump} first={near} onPick={(coin) => (change({ burn: coin }), setOther(false))} onClose={() => setOther(false)} />
        ) : (
          <div className="flex flex-wrap gap-2">
            <Chip on={burn === SELF} onPick={() => change({ burn: SELF })} face={mine}>{calledOwn(symbol, "Your coin")}</Chip>
            <Chip on={burn !== SELF && !own} onPick={() => change({ burn: BLOOD })} face={<TokenFace token={BLOOD} className="size-7" />}>$BLOOD</Chip>
            {own && <Chip on onPick={() => {}} face={<TokenFace token={own} className="size-7 text-[14px]" />}>{called(own)}</Chip>}
            <button type="button" onClick={() => setOther(true)} className={`${CHIP} bg-white/10 text-white/90 hover:bg-white/20`}><Plus size={17} weight="bold" className="ml-1.5" />Another</button>
          </div>
        )}
      </div>
    </fieldset>
  );
}

const CHIP = "flex h-10 min-w-0 cursor-pointer items-center gap-2 rounded-full pl-1.5 pr-3.5 text-[16px] font-semibold transition-colors";

const Chip = ({ on, onPick, face, children }: { on: boolean; onPick: () => void; face: ReactNode; children: string }) => (
  <label className={`${CHIP} ${FOCUS} ${on ? "bg-blood text-white" : "bg-white/10 text-white/90 hover:bg-white/20"}`}>
    <input type="radio" name="burn" checked={on} onChange={onPick} className="sr-only" />
    {face}
    <span className="truncate">{children}</span>
  </label>
);
