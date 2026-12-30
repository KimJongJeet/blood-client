"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { openWith, type Stage } from "@/lib/carry";
import { useCoin } from "@/lib/coin";
import { FEE_MAX, stake } from "@/lib/curve";
import { amountOf, useHoldings } from "@/lib/holdings";
import { poolOpened, usePools } from "@/lib/pools";
import { nice, type Token, toNumber, toUnits } from "@/lib/token";
import { findToken, SOL_TOKEN, USDC_TOKEN, useCommon } from "@/lib/tokens";
import { connectWallet, wallet } from "@/lib/wallet";
import { Act, busy } from "../trade/Act";
import { AmountGlass, levelOf, usable } from "../trade/AmountGlass";
import { Rates } from "../trade/Rates";

const FEES = [25, 50, 100, 200];
/** Opening leaves about 0.004 SOL in the new accounts, and some has to stay for fees. */
const KEEP = 10_000_000n;
const EMPTY = { a: { has: 0n }, b: { has: 0n }, shares: 0n };

/** The card that opens a pool. Whoever fills it first sets its price. */
export function OpenPool() {
  const router = useRouter();
  const { address } = wallet.use();
  const coin = useCoin();
  const common = useCommon();
  const holdings = useHoldings();
  const pools = usePools();
  const [pair, setPair] = useState<[Token, Token]>([SOL_TOKEN, USDC_TOKEN]);
  const [texts, setTexts] = useState<[string, string]>(["", ""]);
  const [fee, setFee] = useState(100);
  const [stage, setStage] = useState<Stage | null>(null);
  const touched = useRef(false);
  const ours = coin?.mint;
  useEffect(() => {
    if (ours) void findToken(ours).then((token) => token && !touched.current && setPair([SOL_TOKEN, token]));
  }, [ours]);

  const units = pair.map((token, i) => toUnits(texts[i], token.decimals));
  const amounts = pair.map((token, i) => toNumber(units[i], token.decimals));
  const balances = pair.map((token) => (address ? amountOf(holdings, token) : null));
  const prices = pair.map((token) => common.find(({ mint }) => mint === token.mint)?.price ?? token.price);
  const same = pools?.find(({ a, b }) => pair.every(({ mint }) => mint === a.mint || mint === b.mint));

  const settle = () => void (busy(stage) || setStage(null));
  const type = (i: 0 | 1) => (text: string) => {
    settle();
    setTexts((old) => (i ? [old[0], text] : [text, old[1]]));
  };
  const pick = (i: 0 | 1) => (token: Token) => {
    settle();
    touched.current = true;
    setPair((old) => (old[1 - i].mint === token.mint ? [old[1], old[0]] : i ? [old[0], token] : [token, old[1]]));
  };
  const act = async () => {
    const user = address ?? (await connectWallet());
    if (!user || !address) return;
    if (!units[0] || !units[1]) return setStage({ at: "failed", why: "Enter both amounts. Together they set the first price." });
    if (!stake(units[0], units[1], EMPTY)) return setStage({ at: "failed", why: "This is too little to open a pool with." });
    for (const [i, balance] of balances.entries()) {
      if (balance !== null && balance < units[i]) return setStage({ at: "failed", why: `You have ${nice(toNumber(balance, pair[i].decimals))} ${pair[i].symbol} in this wallet.` });
    }
    const at = await openWith(user, pair[0], pair[1], units[0], units[1], fee, setStage);
    if (!at) return;
    poolOpened(at);
    router.push(`/pools/${at}`);
  };

  return (
    <div className="card self-start rounded-[24px] border-white/14 bg-[#0a0a0b] p-3.5 pt-4 max-sm:-mx-3 sm:p-6">
      <h2 className="font-display text-[28px] leading-[1.13]">Open a pool</h2>
      {([0, 1] as const).map((i) => (
        <AmountGlass key={i} name={i ? "And" : "You put in"} token={pair[i]} text={texts[i]} onType={type(i)} onPick={pick(i)} balance={balances[i]} most={usable(pair[i], balances[i] ?? 0n, KEEP)} price={prices[i]} level={levelOf(units[i], balances[i], amounts[i] * (prices[i] ?? 1))} seconds={0.7} className={i ? "mt-2" : "mt-4"} />
      ))}
      <p className="mt-3.5 flex min-h-8 items-center px-1 text-[16px] font-medium tabular-nums text-white/85">
        {amounts[0] && amounts[1] ? `1 ${pair[0].symbol} = ${nice(amounts[1] / amounts[0])} ${pair[1].symbol}, the first price` : "The two amounts set the first price"}
      </p>
      <p className="mb-2.5 mt-2 flex justify-between gap-4 px-1 text-[16px] font-medium text-white/85">
        Fee on every swap <Link href="/docs/amm-fees" className="text-white transition-colors hover:text-accent">How fees work</Link>
      </p>
      <Rates name="Fee" value={fee} onChange={setFee} choices={FEES} most={FEE_MAX} />
      <Act stage={stage} onClick={() => void act()} done="The pool is open">
        Open the pool
      </Act>
      <p className="mt-3.5 min-h-6 text-center text-[16px] text-white/65">
        {same ? <>This pair has a pool. <Link href={`/pools/${same.address}`} className="font-medium text-white transition-colors hover:text-accent">Add to it instead</Link></> : "Its accounts keep about 0.004 SOL"}
      </p>
    </div>
  );
}
