"use client";

import { useState } from "react";
import { addTo, type Stage, takeFrom } from "@/lib/carry";
import { type Books, stake, worth } from "@/lib/curve";
import { amountOf, useHoldings } from "@/lib/holdings";
import { fromUnits, nice, percent, type PoolView, toNumber, toUnits } from "@/lib/token";
import { connectWallet, wallet } from "@/lib/wallet";
import { Glass } from "../Glass";
import { Act, busy } from "../trade/Act";
import { AmountGlass, levelOf, usable } from "../trade/AmountGlass";
import { TokenFace } from "../trade/TokenPicker";
import { Cares } from "./Cares";

/** Others may swap between the look at the page and the deposit: a hundredth less than shown is still fine. */
const nearly = (n: bigint) => (n * 99n) / 100n;
const KEEP = 10_000_000n;

export const booksOf = ({ a, b, shares }: PoolView): Books => ({ a: { has: BigInt(a.has) }, b: { has: BigInt(b.has) }, shares: BigInt(shares) });

const TABS = [["add", "Add"], ["take", "Take out"]] as const;

/** The card beside a pool: puts tokens in, takes them out again. */
export function Fill({ pool, onDone }: { pool: PoolView; onDone: () => void }) {
  const [tab, setTab] = useState<(typeof TABS)[number][0]>("add");
  return (
    <div className="card self-start rounded-[24px] border-white/14 bg-[#0a0a0b] p-3.5 pt-4 max-sm:-mx-3 sm:p-6 lg:[@media(height<700px)]:py-4">
      <div className="flex items-center justify-between gap-4">
        <h2 className="font-display text-[28px] leading-[1.13]">Liquidity</h2>
        <div className="flex gap-0.5 rounded-[12px] bg-white/[0.07] p-1">
          {TABS.map(([id, name]) => (
            <button key={id} type="button" aria-pressed={tab === id} onClick={() => setTab(id)} className={`h-9 rounded-[9px] px-3.5 text-[16px] font-medium transition-colors ${tab === id ? "bg-blood text-white" : "text-white/70 hover:text-white"}`}>
              {name}
            </button>
          ))}
        </div>
      </div>
      {tab === "add" ? <Add pool={pool} onDone={onDone} /> : <Take pool={pool} onDone={onDone} />}
    </div>
  );
}

/** Hears it when one that nobody could say anything about has gone through after all. */
const late = (setStage: (stage: Stage) => void, onDone: () => void) => (stage: Stage) => {
  setStage(stage);
  if (stage.at === "done") onDone();
};

function Add({ pool, onDone }: { pool: PoolView; onDone: () => void }) {
  const { address } = wallet.use();
  const holdings = useHoldings();
  const [texts, setTexts] = useState<[string, string]>(["", ""]);
  const [last, setLast] = useState<0 | 1>(0);
  const [stage, setStage] = useState<Stage | null>(null);
  const books = booksOf(pool);
  const sides = [pool.a, pool.b] as const;
  const has = [books.a.has, books.b.has];
  // A pool that has something in it says how much of the other token goes with an amount, rounded up.
  const other = (units: bigint, of: 0 | 1) => (has[of] ? (units * has[1 - of] + has[of] - 1n) / has[of] : 0n);
  const free = books.shares === 0n;
  const typed = toUnits(texts[last], sides[last].decimals);
  const units = [0, 1].map((i) => (free || i === last ? toUnits(texts[i], sides[i].decimals) : other(typed, last)));
  const shown = (i: 0 | 1) => (free || i === last ? texts[i] : units[i] ? fromUnits(units[i], sides[i].decimals) : "");
  const balances = sides.map((side) => (address ? amountOf(holdings, side) : null));
  const cans = sides.map((side, i) => usable(side, balances[i] ?? 0n, KEEP));
  /** The most of one token that the other one lasts for as well. */
  const most = (i: 0 | 1) => {
    if (free || !has[1 - i]) return cans[i];
    const lasts = (cans[1 - i] * has[i]) / has[1 - i];
    return lasts < cans[i] ? lasts : cans[i];
  };
  const got = stake(units[0], units[1], books);
  const part = got ? Number(got.shares) / Number(books.shares + got.shares) : 0;

  const type = (i: 0 | 1) => (text: string) => {
    if (!busy(stage)) setStage(null);
    setLast(i);
    setTexts((old) => (i ? [free ? old[0] : "", text] : [text, free ? old[1] : ""]));
  };
  const act = async () => {
    const user = address ?? (await connectWallet());
    if (!user || !address) return;
    if (stage?.at === "done") return type(last)("");
    if (!got) return setStage({ at: "failed", why: "Enter how much you want to put in." });
    for (const [i, balance] of balances.entries()) {
      if (balance !== null && balance < units[i]) return setStage({ at: "failed", why: `You have ${nice(toNumber(balance, sides[i].decimals))} ${sides[i].symbol} in this wallet.` });
    }
    if ((await addTo(user, pool, units[0], units[1], nearly(got.shares), setStage)).all) onDone();
  };

  return (
    <>
      {([0, 1] as const).map((i) => (
        <AmountGlass key={i} name={i ? "And" : "You put in"} token={sides[i]} text={shown(i)} onType={type(i)} balance={balances[i]} most={most(i)} price={sides[i].price} level={stage?.at === "sending" || stage?.at === "done" ? 0 : levelOf(units[i], balances[i], toNumber(units[i], sides[i].decimals) * (sides[i].price ?? 1))} seconds={0.7} className={i ? "mt-2" : "mt-4"} />
      ))}
      <p className="mt-3.5 flex min-h-8 items-center justify-between gap-4 px-1 text-[16px] font-medium text-white/85">
        Your part of the pool <span className="tabular-nums">{got ? percent(part) : "…"}</span>
      </p>
      {/* The price of a pool concerns whoever puts something in, so nothing is said before there is an amount. */}
      <Cares a={pool.a} b={pool.b} has={free || !typed ? [units[0], units[1]] : [books.a.has, books.b.has]} />
      <Act stage={stage} tell={late(setStage, onDone)} onClick={() => void act()} done="It is in the pool">
        {stage?.at === "done" ? "Add more" : got ? "Add liquidity" : "Enter an amount"}
      </Act>
    </>
  );
}

const PARTS = [25, 50, 75, 100];

function Take({ pool, onDone }: { pool: PoolView; onDone: () => void }) {
  const { address } = wallet.use();
  const holdings = useHoldings();
  const [part, setPart] = useState(50);
  const [stage, setStage] = useState<Stage | null>(null);
  const books = booksOf(pool);
  const held = BigInt(holdings.tokens.find(({ mint }) => mint === pool.sharesMint)?.amount ?? 0);
  const shares = (held * BigInt(part)) / 100n;
  const out = worth(shares, books);

  const act = async () => {
    const user = address ?? (await connectWallet());
    if (!user || !address) return;
    if (!held && !holdings.whole) return setStage({ at: "failed", why: "The wallet cannot be read right now." });
    if (!shares || !out.a || !out.b) return setStage({ at: "failed", why: "Nothing in this pool belongs to this wallet." });
    if ((await takeFrom(user, pool, shares, nearly(out.a), nearly(out.b), setStage)).all) onDone();
  };

  return (
    <>
      <Glass share={held ? (100 - part) / 100 : 0} seconds={0.7} className="mt-4">
        <p className="flex min-h-7 items-center justify-between gap-4 text-[16px] font-medium text-white/80">
          You take out {held > 0n && books.shares > 0n && <span className="tabular-nums">You own {percent(Number(held) / Number(books.shares))} of the pool</span>}
        </p>
        <p className="figures mt-3 text-[clamp(2.4rem,9vw,3.2rem)]">{part}%</p>
        <input type="range" min={1} max={100} value={part} onChange={(event) => (busy(stage) || setStage(null), setPart(Number(event.target.value)))} aria-label="How much of your part to take out" className="slide mt-2" />
        <div className="mt-1.5 grid grid-cols-4 gap-2">
          {PARTS.map((one) => (
            <button key={one} type="button" onClick={() => setPart(one)} className={`h-10 rounded-[11px] border text-[16px] font-semibold tabular-nums transition-colors ${one === part ? "border-white/60 bg-black/50" : "border-white/20 bg-black/30 hover:bg-black/60"}`}>{one}%</button>
          ))}
        </div>
      </Glass>
      <dl className="mt-3 grid gap-1 px-1">
        {([[pool.a, out.a], [pool.b, out.b]] as const).map(([side, amount]) => (
          <div key={side.mint} className="flex min-h-11 items-center justify-between gap-4 text-[17px]">
            <dt className="flex items-center gap-2.5 font-medium"><TokenFace token={side} className="size-7 text-[14px]" /> {side.symbol}</dt>
            <dd className="font-semibold tabular-nums">{nice(toNumber(amount, side.decimals))}</dd>
          </div>
        ))}
      </dl>
      <Act stage={stage} tell={late(setStage, onDone)} onClick={() => void act()} done="It is back in your wallet">
        Take out
      </Act>
    </>
  );
}
